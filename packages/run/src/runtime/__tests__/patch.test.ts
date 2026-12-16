import assert from "assert";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { fileURLToPath } from "url";

import { pagePathname, patchPathname } from "../patch-url";

// The router runs against a jsdom document with the page's globals faked:
// `fetch` answers from a script of responses, `location` and `history`
// record what the browser would have done, and `scrollTo` moves `scrollY`
// no further than the page's height allows.
describe("patch router", () => {
  let dom: JSDOM;
  let requests: Request[];
  // The signal each request was fetched with.
  let signals: (AbortSignal | undefined)[];
  // The body each request was fetched with, as the page gave it.
  let bodies: unknown[];
  let responses: (() => Response | Promise<Response>)[];
  let applied: string[];
  let applyResult: boolean | Promise<boolean>;
  let onApply: ((frame: string) => void) | undefined;
  // Runs as the router calls `patch()`, where marko reads the event under way.
  let onPatch: (() => void) | undefined;
  let held: Promise<unknown> | undefined;
  // A frame that waits on its own, as one waiting for lazy modules does.
  let heldFrames: Record<string, Promise<unknown>>;
  let maxScroll: number;
  let calls: string[];
  let entries: { url: string; state: unknown }[];
  let index: number;
  let loc: URL;
  let router: (page: typeof patch, routes: RegExp) => void;
  // The live response's stop: the next `patch()` calls it.
  let current: (() => void) | undefined;
  // Each `patch()` call's `replay`.
  let replays: (1 | undefined)[];
  // Every submit, read once its dispatch ended: one none prevented is the browser's own.
  let submitted: SubmitEvent[];
  const natives = () =>
    submitted.reduce((n, ev) => (ev.defaultPrevented ? n : n + 1), 0);

  const encoder = new TextEncoder();
  const markers = { "content-type": "text/javascript;charset=UTF-8" };
  // Build `1`'s patch: its build's line, then each frame a chunk of its own,
  // as a server flushes them.
  const patchResponse = (frames: string[]) => {
    frames = ["1", ...frames];
    return new Response(
      new ReadableStream({
        pull(controller) {
          const frame = frames.shift();
          if (frame === undefined) controller.close();
          else controller.enqueue(encoder.encode(frame + "\n"));
        },
      }),
      { headers: markers },
    );
  };
  const withUrl = (response: Response, url: string): Response =>
    Object.defineProperties(response, {
      url: { value: url },
      // A fetched response's clone keeps its URL.
      clone: {
        value: () => withUrl(Response.prototype.clone.call(response), url),
      },
    });
  // The server's refusal of another build's request.
  const stale = () => new Response(null, { status: 412 });
  // The server's in-band answer to a redirect it can't have the fetch follow.
  const inBand = (location: string) =>
    new Response(null, { status: 202, headers: { location } });
  // A patch response whose frames the test sends, each a chunk of its own.
  const streamResponse = (url: string) => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const response = withUrl(
      new Response(
        new ReadableStream({
          start: (c) => (body = c).enqueue(encoder.encode("1\n")),
        }),
        { headers: markers },
      ),
      url,
    );
    return {
      response,
      send: (frame: string) => body.enqueue(encoder.encode(frame + "\n")),
      end: () => body.close(),
      // The body fails, as one the network or the browser stops does.
      cut: () => body.error(new TypeError("network")),
    };
  };
  // Marko's side, as `patch($global)` gives it: each line after the build's is a frame, applied
  // once `held` settles (as `applyResult` says) and reported, the page committed before the first.
  const patch = (signal: AbortSignal, replay?: unknown) => {
    onPatch?.();
    // Marko only reads whether it is a replay.
    replays.push(replay ? 1 : undefined);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    // The signal, a failure or the next `patch()` stops the response at once,
    // with no callbacks.
    const stop = () => {
      if (current === stop) {
        current = undefined;
        reader?.cancel().catch(() => {});
      }
    };
    current?.();
    current = stop;
    signal.addEventListener("abort", stop);
    const live = () => current === stop;
    const apply = async (
      res: Response,
      onCommit: () => void,
      onApplied: () => void,
      onEnd: () => void,
      onFail: () => void,
    ) => {
      let committed = false;
      let ended = false;
      let waiting = 0;
      const fail = () => {
        if (live()) {
          stop();
          onFail();
        }
      };
      const done = (ok: boolean) =>
        ok ? live() && (onApplied(), --waiting || (ended && onEnd())) : fail();
      const applyFrame = (frame: string) => {
        if (!committed) {
          committed = true;
          onCommit();
        }
        applied.push(frame);
        calls.push(`apply ${frame}`);
        onApply?.(frame);
        const result = applyResult;
        if (typeof result === "object") result.then(done);
        else done(result);
      };
      // Only script applies, checked before the body downloads, as marko checks.
      if (
        !live() ||
        !res.body ||
        !/^\w+\/javascript\b/i.test(res.headers.get("content-type")!)
      ) {
        return fail();
      }
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      let build = "1";
      try {
        for (let read; !(read = await reader.read()).done;) {
          const lines = (
            buffered + decoder.decode(read.value, { stream: true })
          ).split("\n");
          buffered = lines.pop()!;
          for (const frame of lines) {
            if (!live()) break;
            if (build) {
              if (frame !== build) return fail();
              build = "";
              continue;
            }
            waiting++;
            const wait = heldFrames[frame] || held;
            if (wait) wait.then(() => live() && applyFrame(frame));
            else applyFrame(frame);
          }
        }
      } catch {
        return fail();
      }
      if (live()) {
        ended = true;
        if (buffered || build) fail();
        else if (!waiting) onEnd();
      }
    };
    return [{ "x-marko-patch": "b1;" }, apply] as const;
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  // A history traversal: the entry changes, then `popstate` fires.
  const traverse = (delta: number) => {
    index += delta;
    loc.href = entries[index].url;
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    return tick();
  };
  // The browser's own fragment navigation: a new entry with no state.
  const fragment = (hash: string) => {
    entries.splice(++index, Infinity, {
      url: new URL(hash, loc.href).href,
      state: null,
    });
    return traverse(0);
  };
  // A scroll the user makes, which the browser reports.
  const scrollBy = (y: number) => {
    (globalThis as any).scrollY = y;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
  };
  const click = (selector: string, init: MouseEventInit = {}) => {
    const el = dom.window.document.querySelector(selector)!;
    el.dispatchEvent(
      new dom.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
    return tick();
  };
  const submit = (selector: string, submitter?: string) => {
    const form = dom.window.document.querySelector(selector) as HTMLFormElement;
    form.requestSubmit(
      submitter ? (form.querySelector(submitter) as HTMLElement) : undefined,
    );
    return tick();
  };
  // Marko's write of an uncontrolled field's default, which leaves what it shows.
  const writeDefault = (selector: string, value: string) => {
    const el = field(selector);
    const shown = el.value;
    el.defaultValue = value;
    el.value = shown;
  };
  const field = (selector: string) =>
    dom.window.document.querySelector(selector) as HTMLInputElement;
  // The user's edit of a field, which fires `input` as a browser does.
  const type = (selector: string, value: string) => {
    const el = field(selector);
    el.value = value;
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  // Counts a form's resets.
  const countResets = (selector: string) => {
    const resets = { all: 0 };
    field(selector).addEventListener("reset", () => resets.all++);
    return resets;
  };

  const globals = [
    "document",
    "FormData",
    "HTMLFormElement",
    "addEventListener",
    "scrollX",
    "scrollY",
    "scrollTo",
    "location",
    "history",
    "sessionStorage",
    "fetch",
    "MARKO_RUN_PATCH_FILES",
  ];
  const saved: Record<string, unknown> = {};

  afterEach(() => {
    dom.window.close();
    for (const name of globals) {
      if (name in saved) (globalThis as any)[name] = saved[name];
      else delete (globalThis as any)[name];
    }
  });

  beforeEach(async () => {
    for (const name of globals) {
      if (name in globalThis) saved[name] = (globalThis as any)[name];
    }
    dom = new JSDOM(
      `<a id=page href="/search">s</a>
       <a id=self href="/cart?x=1">c</a>
       <a id=item href="/item/3#reviews">i</a>
       <a id=to-later href="/item/3#later">l</a>
       <a id=to-text href="/item/3#:~:text=reviews">t</a>
       <a id=api href="/api/x">a</a>
       <a id=signout href="/signout">o</a>
       <a id=file href="/files/report.txt">f</a>
       <a id=file-dl download href="/files/report.txt">f</a>
       <a id=ping href="/ping">p</a>
       <a id=docs href="/docs">d</a>
       <a id=home href="/">h</a>
       <a id=blog href="/blog/">b</a>
       <a id=ext href="https://other.example/search">e</a>
       <a id=rel rel="nofollow external" href="/search">r</a>
       <a id=rel-upper rel="EXTERNAL" href="/search">r</a>
       <a id=hash href="#top">h</a>
       <a id=blank target=_blank href="/search">b</a>
       <form id=get action="/search"><input name=q value=a><button id=go>go</button></form>
       <form id=post method=post action="/cart"><input name=id value=1><button>add</button></form>
       <form id=docs-get action="/docs"><input name=v value=1><button>d</button></form>
       <form id=docs-post method=post action="/docs"><button>d</button></form>
       <form id=docs-ext rel=external method=post action="/docs"><button>d</button></form>
       <form id=api-post method=post action="/api/x"><button>a</button></form>
       <form id=signout-post method=post action="/signout"><button>o</button></form>
       <form id=filter action="/filter"><input name=year value=2010><button>f</button></form>
       <h2 id=reviews>reviews</h2>`,
      { url: "http://app.example/cart?x=1" },
    );
    // jsdom rejects a null submitter, which the spec and browsers accept.
    const { prototype } = dom.window.HTMLFormElement;
    const { requestSubmit } = prototype;
    prototype.requestSubmit = function (submitter) {
      requestSubmit.call(this, submitter ?? undefined);
    };
    requests = [];
    signals = [];
    bodies = [];
    responses = [];
    replays = [];
    applied = [];
    applyResult = true;
    calls = [];
    const g = globalThis as any;
    g.document = dom.window.document;
    g.FormData = dom.window.FormData;
    g.HTMLFormElement = dom.window.HTMLFormElement;
    g.addEventListener = dom.window.addEventListener.bind(dom.window);
    g.sessionStorage = dom.window.sessionStorage;
    g.scrollX = 0;
    g.scrollY = 40;
    // The build's patch URLs, as run's plugin defines them for its server.
    g.MARKO_RUN_PATCH_FILES = false;
    maxScroll = Infinity;
    onApply = undefined;
    onPatch = undefined;
    held = undefined;
    heldFrames = {};
    g.scrollTo = (x: number, y: number) => {
      calls.push(`scrollTo ${x},${y}`);
      const was = g.scrollY;
      g.scrollY = Math.min(y, maxScroll);
      if (g.scrollY !== was)
        dom.window.dispatchEvent(new dom.window.Event("scroll"));
    };
    dom.window.Element.prototype.scrollIntoView = function () {
      calls.push(`scrollIntoView #${this.id}`);
    };
    loc = new URL(dom.window.location.href);
    entries = [{ url: loc.href, state: null }];
    index = 0;
    g.location = {
      get href() {
        return loc.href;
      },
      get origin() {
        return loc.origin;
      },
      get pathname() {
        return loc.pathname;
      },
      get search() {
        return loc.search;
      },
      get hash() {
        return loc.hash;
      },
      assign(url: string) {
        calls.push(`assign ${url}`);
        const next = new URL(url, loc.href);
        if (next.hash && next.href.split("#")[0] === loc.href.split("#")[0])
          void fragment(next.hash);
      },
      replace(url: string) {
        calls.push(`replace ${url}`);
        const next = new URL(url, loc.href);
        // A fragment of the shown document navigates within it: the entry is
        // replaced with no state and `popstate` fires at once.
        if (
          next.hash &&
          next.pathname + next.search === loc.pathname + loc.search
        ) {
          loc.href = next.href;
          entries[index] = { url: loc.href, state: null };
          dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
        }
      },
      reload: () => calls.push("reload"),
    };
    g.history = {
      get state() {
        return structuredClone(entries[index].state);
      },
      scrollRestoration: "auto",
      pushState(state: unknown, _: string, url: string) {
        calls.push(`push ${url}`);
        loc.href = new URL(url, loc.href).href;
        entries.splice(++index, Infinity, {
          url: loc.href,
          state: structuredClone(state),
        });
      },
      go(delta: number) {
        calls.push(`go ${delta}`);
        setTimeout(() => traverse(delta));
      },
      replaceState(state: unknown, _: string, url?: string) {
        if (url) {
          calls.push(`replace-state ${url}`);
          loc.href = new URL(url, loc.href).href;
        }
        entries[index] = { url: loc.href, state: structuredClone(state) };
      },
    };
    g.fetch = async (input: string, init?: RequestInit) => {
      // A browser resolves a path against the page's URL.
      requests.push(new Request(new URL(input, loc.href), init));
      signals.push(init?.signal || undefined);
      bodies.push(init?.body);
      const next = responses.shift();
      if (!next) throw new TypeError("network");
      return next();
    };
    submitted = [];
    // First in every submit's path, before the router's and the page's listeners.
    dom.window.addEventListener("submit", (ev) => submitted.push(ev), true);
    ({ router } = await import(`../patch.ts?${Math.random()}`));
    // Pages, and GET or POST routes with no page; `/api/x` is a route answering neither
    // GET nor POST, which codegen leaves out.
    router(
      patch,
      /^(?:\/signout|\/filter|\/files\/[^/]+|\/ping|\/|\/blog\/|\/cart|\/search|\/item\/[^/]+|\/docs)$/,
    );
  });

  it("patches a page link, pushing history on the first frame only", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{a:1}", "{b:2}"]), "http://app.example/search"),
    );
    await click("#page");
    // Marko's headers, as it gave them; nothing else asks for a patch.
    assert.equal(requests[0].headers.get("x-marko-patch"), "b1;");
    assert.equal(requests[0].headers.get("accept"), null);
    assert.deepEqual(applied, ["{a:1}", "{b:2}"]);
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {a:1}",
      "scrollTo 0,0",
      "apply {b:2}",
    ]);
  });

  it("requests a page's patch at the URL `patch-url.ts` names, and lands on its page", async () => {
    const pages = [
      ["#item", "/item/3", "#reviews"],
      ["#home", "/", ""],
      ["#blog", "/blog/", ""],
    ];
    const urls = pages.map(
      ([, pathname]) => "http://app.example" + patchPathname(pathname),
    );
    for (const [i, [selector]] of pages.entries()) {
      responses.push(() => withUrl(patchResponse(["{}"]), urls[i]));
      await click(selector);
    }
    // Before the fragment, which a fetch never sends.
    assert.deepEqual(
      requests.map((request) => request.url),
      urls,
    );
    assert.deepEqual(
      calls.filter((call) => call.startsWith("push")),
      urls.map(
        (url, i) =>
          "push http://app.example" +
          pagePathname(new URL(url).pathname) +
          pages[i][2],
      ),
    );
  });

  it("requests and lands on a page's patch under the app's base", async () => {
    ({ router } = await import(`../patch.ts?${Math.random()}`));
    router(patch, /^\/shop(?:(\/|\/search))\/?$/);
    dom.window.document.body.insertAdjacentHTML(
      "beforeend",
      `<a id=shop href="/shop/search?q=a">s</a><a id=shop-home href="/shop/">h</a>`,
    );
    for (const [selector, url] of [
      ["#shop", "http://app.example/shop/search!?q=a"],
      ["#shop-home", "http://app.example/shop/!"],
    ]) {
      responses.push(() => withUrl(patchResponse(["{}"]), url));
      await click(selector);
    }
    assert.deepEqual(
      requests.map((request) => request.url),
      ["http://app.example/shop/search!?q=a", "http://app.example/shop/!"],
    );
    assert.deepEqual(
      calls.filter((call) => call.startsWith("push")),
      [
        "push http://app.example/shop/search?q=a",
        "push http://app.example/shop/",
      ],
    );
  });

  it("requests a static host's patch file at the path its trailing-slash policy leaves", async () => {
    // A document of their own, so only these static builds' routers take its links.
    dom.window.close();
    dom = new JSDOM("", { url: loc.href });
    const g = globalThis as any;
    g.document = dom.window.document;
    g.addEventListener = dom.window.addEventListener.bind(dom.window);
    // Each policy's router has its own Vite base (pages are at `/` for a URL base), whose
    // root keeps its slash even where a catch-all route makes the root without it a route.
    for (const [files, base, pages] of [
      [
        "true",
        "/i/",
        [
          ["/i/", "/i/index.js"],
          ["/i/blog/", "/i/blog/index.js"],
          ["/i/blog", "/i/blog.js"],
        ],
      ],
      [
        '"remove"',
        "/r/",
        [
          ["/r/", "/r/index.js"],
          ["/r/blog/", "/r/blog.js", "/r/blog"],
          ["/r/blog?q=a", "/r/blog.js?q=a"],
        ],
      ],
      [
        '"add"',
        "/a/",
        [
          ["/a/", "/a/index.js"],
          ["/a/blog", "/a/blog/index.js", "/a/blog/"],
          ["/a/blog/", "/a/blog/index.js"],
        ],
      ],
      // Last: its router, at the origin's root, would take every link after it.
      [
        '"remove"',
        "https://cdn.example/app/",
        [
          ["/", "/index.js"],
          ["/blog/", "/blog.js", "/blog"],
        ],
      ],
    ] as const) {
      // Built as a static build's client is, with its Vite base.
      const { outputFiles } = await build({
        entryPoints: [fileURLToPath(new URL("../patch.ts", import.meta.url))],
        write: false,
        format: "esm",
        logLevel: "silent",
        define: {
          MARKO_RUN_PATCH_FILES: files,
          "import.meta.env.BASE_URL": JSON.stringify(base),
        },
      });
      ({ router } = await import(
        "data:text/javascript," + encodeURIComponent(outputFiles[0].text)
      ));
      const root = base.startsWith("/") ? base.slice(0, -1) : "";
      router(patch, new RegExp(`^${root}(?:(/|/blog|(?:/.*)?))/?$`));
      for (const [page, file, landed = page.replace(/\?.*/, "")] of pages) {
        dom.window.document.body.insertAdjacentHTML(
          "beforeend",
          `<a id=static href="${page}">s</a>`,
        );
        responses.push(() =>
          withUrl(patchResponse(["{}"]), "http://app.example" + file),
        );
        await click("#static");
        dom.window.document.getElementById("static")!.remove();
        assert.equal(requests.at(-1)!.url, "http://app.example" + file);
        assert.equal(
          calls.filter((call) => call.startsWith("push")).at(-1),
          "push http://app.example" + landed + new URL(page, loc).search,
        );
      }
    }
  });

  it("loads a page a static host has no patch for from the link's own URL", async () => {
    (globalThis as any).MARKO_RUN_PATCH_FILES = "add";
    for (const url of [
      "http://app.example/search/index.js",
      "http://app.example/404/",
    ]) {
      responses.push(() =>
        withUrl(
          new Response("<html>", { headers: { "content-type": "text/html" } }),
          url,
        ),
      );
      await click("#page");
      assert.equal(requests.at(-1)!.url, "http://app.example/search/index.js");
      assert.equal(calls.at(-1), "assign http://app.example/search");
    }
  });

  it("lands on the page whose patch URL a redirect went to", async () => {
    for (const url of [
      "http://app.example/cart!?x=2",
      "http://app.example/!",
      "http://app.example/blog/!?q=a!",
    ]) {
      responses.push(() => withUrl(patchResponse(["{}"]), url));
      await click("#page");
    }
    responses.push(() =>
      withUrl(
        new Response("<html>", { headers: { "content-type": "text/html" } }),
        "http://app.example/login!?next=%2Fcart",
      ),
    );
    await click("#page");
    assert.deepEqual(
      calls.filter((call) => /^(push|assign)/.test(call)),
      [
        "push http://app.example/cart?x=2",
        "push http://app.example/",
        "push http://app.example/blog/?q=a!",
        "assign http://app.example/login?next=%2Fcart",
      ],
    );
  });

  it("resolves a link and a form against the page's `<base>`", async () => {
    dom.window.document.head.insertAdjacentHTML(
      "beforeend",
      `<base href="/item/">`,
    );
    dom.window.document.body.insertAdjacentHTML(
      "beforeend",
      `<a id=based href="3">3</a><form id=based-form action="4"><button>4</button></form><form id=here-form><input name=q value=b></form>`,
    );
    for (const path of ["/item/3", "/item/4", "/item/4?q=b"]) {
      responses.push(() =>
        withUrl(patchResponse(["{}"]), "http://app.example" + path),
      );
    }
    await click("#based");
    await submit("#based-form");
    // A form with no action submits to the page's URL (now /item/4), not its `<base>`.
    await submit("#here-form");
    assert.deepEqual(
      requests.map((request) => request.url),
      [
        "http://app.example/item/3!",
        "http://app.example/item/4!",
        "http://app.example/item/4!?q=b",
      ],
    );
  });

  // A sign-out answering a redirect lands on its page; anything else is the browser's.
  it("patches a GET link to a route with no page, landing on the page it redirects to", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/!"),
    );
    await click("#signout");
    assert.equal(requests[0].url, "http://app.example/signout!");
    assert.deepEqual(applied, ["{}"]);
    assert.equal(calls[0], "push http://app.example/");
  });

  // Marko's `apply` refuses the handler's own answer, which isn't script.
  it("loads a download from a route with no page natively", async () => {
    responses.push(() =>
      withUrl(
        new Response("report", {
          headers: {
            "content-type": "text/plain",
            "content-disposition": "attachment",
          },
        }),
        "http://app.example/files/report.txt!",
      ),
    );
    await click("#file");
    assert.equal(requests.length, 1);
    assert.deepEqual(applied, []);
    assert.deepEqual(calls, ["assign http://app.example/files/report.txt"]);
  });

  it("keeps the page as it is when a route with no page answers 204", async () => {
    responses.push(() =>
      withUrl(new Response(null, { status: 204 }), "http://app.example/ping!"),
    );
    await click("#ping");
    assert.equal(requests.length, 1);
    assert.deepEqual(calls, []);
  });

  it("leaves clicks inside an editable link to the editor", async () => {
    const link = dom.window.document.querySelector("#page")!;
    link.innerHTML = '<svg></svg><span contenteditable="false">draft</span>';
    // jsdom lacks isContentEditable and would follow the link itself.
    Object.defineProperty(link, "isContentEditable", { value: true });
    for (const child of ["svg", "span"]) {
      dom.window.addEventListener("click", (ev) => ev.preventDefault(), {
        once: true,
      });
      await click("#page " + child);
    }
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, []);
  });

  it("leaves a `download` link to a route with no page to the browser, fetching nothing", async () => {
    await click("#file-dl");
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, []);
  });

  it("patches a GET form to a route with no page through its in-band redirect", async () => {
    responses.push(
      () =>
        withUrl(inBand("/?year=2010"), "http://app.example/filter!?year=2010"),
      () => withUrl(patchResponse(["{}"]), "http://app.example/!?year=2010"),
    );
    await submit("#filter");
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.url}`),
      [
        "GET http://app.example/filter!?year=2010",
        "GET http://app.example/!?year=2010",
      ],
    );
    assert.deepEqual(calls, [
      "push http://app.example/?year=2010",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  // A redirect naming no fragment keeps the request's, as a fetch's location does.
  it("keeps a form's or link's fragment across an in-band redirect naming none", async () => {
    dom.window.document.body.insertAdjacentHTML(
      "beforeend",
      `<form id=results action="/filter#results"><input name=year value=2010></form><a id=bye href="/signout#bye">o</a>`,
    );
    responses.push(
      () =>
        withUrl(inBand("/?year=2010"), "http://app.example/filter!?year=2010"),
      () => withUrl(patchResponse(["{}"]), "http://app.example/!?year=2010"),
      () => withUrl(inBand("/"), "http://app.example/signout!"),
      () => withUrl(patchResponse(["{}"]), "http://app.example/!"),
      () =>
        withUrl(
          inBand("/?year=2010#top"),
          "http://app.example/filter!?year=2010",
        ),
      () => withUrl(patchResponse(["{}"]), "http://app.example/!?year=2010"),
    );
    await submit("#results");
    await click("#bye");
    // One the redirect names wins.
    await submit("#results");
    assert.deepEqual(
      calls.filter((call) => call.startsWith("push")),
      [
        "push http://app.example/?year=2010#results",
        "push http://app.example/#bye",
        "push http://app.example/?year=2010#top",
      ],
    );
  });

  it("goes back and forward across a GET form's redirect from a route with no page by patches", async () => {
    responses.push(
      () =>
        withUrl(inBand("/?year=2010"), "http://app.example/filter!?year=2010"),
      () =>
        withUrl(patchResponse(["{2010}"]), "http://app.example/!?year=2010"),
    );
    await submit("#filter");
    responses.push(() =>
      withUrl(patchResponse(["{cart}"]), "http://app.example/cart!?x=1"),
    );
    await traverse(-1);
    await traverse(1);
    assert.deepEqual(
      requests.map((request) => request.url),
      [
        "http://app.example/filter!?year=2010",
        "http://app.example/!?year=2010",
        "http://app.example/cart!?x=1",
      ],
    );
    assert.deepEqual(applied, ["{2010}", "{cart}", "{2010}"]);
    assert.equal(loc.href, "http://app.example/?year=2010");
    assert.deepEqual(
      calls.filter((call) => /^(assign|replace |reload)/.test(call)),
      [],
    );
  });

  // Post/Redirect/Get: the server answers a 301, 302 or 303 in-band.
  it("patches a POST form to a route with no page through its in-band redirect, getting the target", async () => {
    responses.push(
      () => withUrl(inBand("/"), "http://app.example/signout!"),
      () => withUrl(patchResponse(["{home}"]), "http://app.example/!"),
    );
    await submit("#signout-post");
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.url}`),
      ["POST http://app.example/signout!", "GET http://app.example/!"],
    );
    assert.equal(bodies[1], undefined);
    assert.deepEqual(calls, [
      "push http://app.example/",
      "apply {home}",
      "scrollTo 0,0",
    ]);
  });

  // The server points a 307 or 308 at the target's patch URL, which the fetch posts to again.
  it("lands a POST form to a route with no page on the page its 307 posted it on to", async () => {
    responses.push(() =>
      Object.defineProperty(
        withUrl(patchResponse(["{cart}"]), "http://app.example/cart!"),
        "redirected",
        { value: true },
      ),
    );
    await submit("#signout-post");
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.url}`),
      ["POST http://app.example/signout!"],
    );
    assert.deepEqual(calls, [
      "push http://app.example/cart",
      "apply {cart}",
      "scrollTo 0,0",
    ]);
  });

  // The app's `+500`, which the server renders as the patch of a route that throws.
  const errorPage = () =>
    new Response(patchResponse(["{500}"]).body, {
      status: 500,
      headers: markers,
    });
  for (const [method, selector, patchUrl, landing] of [
    [
      "GET",
      "#filter",
      "http://app.example/filter!?year=2010",
      "http://app.example/filter?year=2010",
    ],
    [
      "POST",
      "#signout-post",
      "http://app.example/signout!",
      "http://app.example/signout",
    ],
  ] as const) {
    it(`applies the error page a ${method} form's route with no page answers in place`, async () => {
      responses.push(() => withUrl(errorPage(), patchUrl));
      await submit(selector);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, method);
      assert.deepEqual(calls, [
        `push ${landing}`,
        "apply {500}",
        "scrollTo 0,0",
      ]);
    });
  }

  // The page stays as it was until the document replaces it.
  for (const [answer, response, landing] of [
    [
      "the handler's own content",
      () => new Response("<p>", { headers: { "content-type": "text/html" } }),
      "http://app.example/filter?year=2010",
    ],
    [
      "a status other than a redirect",
      () => new Response("bad year", { status: 400 }),
      "http://app.example/filter?year=2010",
    ],
    [
      "an error with no error page",
      () => new Response(null, { status: 500 }),
      "http://app.example/filter?year=2010",
    ],
    [
      "a redirect off the origin",
      () => inBand("https://sso.example/"),
      "https://sso.example/",
    ],
    [
      "a redirect to no route",
      () => inBand("/api/x"),
      "http://app.example/api/x",
    ],
  ] as const) {
    it(`loads a GET form's document when a route with no page answers ${answer}`, async () => {
      responses.push(() =>
        withUrl(response(), "http://app.example/filter!?year=2010"),
      );
      await submit("#filter");
      assert.equal(natives(), 0);
      assert.deepEqual(
        requests.map((request) => request.url),
        ["http://app.example/filter!?year=2010"],
      );
      assert.deepEqual(applied, []);
      assert.deepEqual(calls, [`assign ${landing}`]);
    });
  }

  for (const [status, body] of [
    [500, null],
    [502, "Bad Gateway"],
    [504, null],
  ] as const) {
    it(`keeps the page without retrying a POST that answers ${status} without a patch`, async () => {
      responses.push(() =>
        withUrl(new Response(body, { status }), "http://app.example/signout!"),
      );
      await submit("#signout-post");
      await tick();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, "POST");
      assert.equal(natives(), 0);
      assert.deepEqual(calls, []);
    });
  }

  // Nothing applied: the browser submits it again, showing what it would have; its handler runs twice.
  for (const [answer, response] of [
    ["run's refusal of its body", () => new Response(null, { status: 400 })],
    [
      "run's refusal of a body too large",
      () => new Response(null, { status: 413 }),
    ],
    ["run's refusal of its type", () => new Response(null, { status: 415 })],
    [
      "content of its own",
      () =>
        new Response("<p>thanks</p>", {
          headers: { "content-type": "text/html" },
        }),
    ],
  ] as const) {
    it(`resubmits a POST natively when a route with no page answers ${answer}`, async () => {
      responses.push(() => withUrl(response(), "http://app.example/signout!"));
      await submit("#signout-post");
      await tick();
      assert.deepEqual(
        requests.map((request) => `${request.method} ${request.url}`),
        ["POST http://app.example/signout!"],
      );
      assert.equal(natives(), 1);
      assert.deepEqual(applied, []);
      assert.deepEqual(calls, []);
    });
  }

  // A patch means its mutation ran, so one cut before it applies loads its URL, as a fetch failing does.
  it("resubmits no POST whose patch breaks before it commits, even waiting on lazy modules", async () => {
    const cutAfterBuild = streamResponse("http://app.example/cart");
    responses.push(() => cutAfterBuild.response);
    await submit("#post");
    cutAfterBuild.cut();
    await tick();
    heldFrames["{lazy}"] = new Promise(() => {});
    const cutWhileHeld = streamResponse("http://app.example/cart");
    responses.push(() => cutWhileHeld.response);
    await submit("#post");
    cutWhileHeld.send("{lazy}");
    await tick();
    cutWhileHeld.cut();
    await tick();
    assert.equal(natives(), 0);
    assert.deepEqual(applied, []);
    assert.deepEqual(calls, [
      "assign http://app.example/cart",
      "assign http://app.example/cart",
    ]);
  });

  // The browser's navigation away stands: its answer arriving after `beforeunload` sends nothing again.
  it("leaves the page as it is when a POST's answer applies nothing as the page starts leaving", async () => {
    let answer!: (response: Response) => void;
    responses.push(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    );
    await submit("#signout-post");
    dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
    answer(
      withUrl(
        new Response(null, { status: 400 }),
        "http://app.example/signout!",
      ),
    );
    await tick();
    assert.equal(natives(), 0);
    assert.equal(requests.length, 1);
    assert.deepEqual(calls, []);
  });

  it("resubmits no POST whose answer redirects or patches, even once the patch fails", async () => {
    responses.push(
      () =>
        withUrl(inBand("https://sso.example/"), "http://app.example/signout!"),
      () => withUrl(inBand("/api/x"), "http://app.example/signout!"),
      () => withUrl(patchResponse(["{}"]), "http://app.example/signout!"),
    );
    await submit("#signout-post");
    await submit("#signout-post");
    applyResult = false;
    await submit("#signout-post");
    await tick();
    assert.equal(natives(), 0);
    assert.deepEqual(loads(), [
      "assign https://sso.example/",
      "assign http://app.example/api/x",
      "reload",
    ]);
  });

  it("keeps the page as it is when a form's route with no page answers 204 or 205", async () => {
    responses.push(
      () =>
        withUrl(
          new Response(null, { status: 204 }),
          "http://app.example/filter!?year=2010",
        ),
      () =>
        withUrl(
          new Response(null, { status: 205 }),
          "http://app.example/signout!",
        ),
    );
    await submit("#filter");
    await submit("#signout-post");
    assert.deepEqual(
      requests.map((request) => request.method),
      ["GET", "POST"],
    );
    assert.deepEqual(calls, []);
  });

  it("loads a GET form's document when its request to a route with no page fails", async () => {
    await submit("#filter");
    assert.equal(requests[0].url, "http://app.example/filter!?year=2010");
    assert.deepEqual(calls, ["assign http://app.example/filter?year=2010"]);
  });

  it("keeps the page as it was when a POST to a route with no page fails, sending it once", async () => {
    await submit("#signout-post");
    assert.equal(natives(), 0);
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.url}`),
      ["POST http://app.example/signout!"],
    );
    assert.deepEqual(calls, []);
  });

  it("leaves the browser its own links", async () => {
    await click("#api");
    await click("#ext");
    await click("#rel");
    await click("#rel-upper");
    await click("#hash");
    await click("#blank");
    await click("#page", { ctrlKey: true });
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, []);
  });

  it("loads the document when the answer is not a patch", async () => {
    responses.push(() =>
      withUrl(
        new Response("<html>", { headers: { "content-type": "text/html" } }),
        "http://app.example/login",
      ),
    );
    await click("#page");
    assert.deepEqual(calls, ["assign http://app.example/login"]);
  });

  // A route serving what a user uploaded can start with the public build's line, which
  // marko's `apply` refuses as no script.
  it("loads the document when an answer that is not JavaScript starts with the build's line", async () => {
    responses.push(() =>
      withUrl(
        new Response("1\n{}\n", {
          headers: { "content-type": "text/plain;charset=UTF-8" },
        }),
        "http://app.example/search",
      ),
    );
    await click("#page");
    assert.deepEqual(applied, []);
    assert.deepEqual(calls, ["assign http://app.example/search"]);
  });

  it("keeps the link's fragment where it loads the document instead", async () => {
    responses.push(() =>
      withUrl(
        new Response("<html>", { headers: { "content-type": "text/html" } }),
        "http://app.example/item/3",
      ),
    );
    await click("#item");
    for (const location of [
      "https://pay.example/checkout",
      "https://pay.example/checkout#pay",
    ]) {
      responses.push(() =>
        withUrl(inBand(location), "http://app.example/item/3"),
      );
      await click("#item");
    }
    assert.deepEqual(calls, [
      "assign http://app.example/item/3#reviews",
      "assign https://pay.example/checkout#reviews",
      "assign https://pay.example/checkout#pay",
    ]);
  });

  // Only a redirect answered in-band is a 202 naming where it went.
  it("loads where it landed when a response other than a 202 names a location", async () => {
    for (const status of [200, 201]) {
      responses.push(() =>
        withUrl(
          new Response(null, {
            status,
            headers: { location: "javascript:alert(1)" },
          }),
          "http://app.example/item/3",
        ),
      );
      await click("#item");
    }
    assert.deepEqual(calls, [
      "assign http://app.example/item/3#reviews",
      "assign http://app.example/item/3#reviews",
    ]);
  });

  it("loads the document when the server refuses a read of a stale build", async () => {
    responses.push(() => withUrl(stale(), "http://app.example/search"));
    await click("#page");
    assert.deepEqual(applied, []);
    assert.deepEqual(calls, ["assign http://app.example/search"]);
  });

  it("applies an error page the server answered as a patch", async () => {
    responses.push(() =>
      withUrl(
        new Response("1\n{}\n", { status: 404, headers: markers }),
        "http://app.example/search",
      ),
    );
    await click("#page");
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  it("loads the document when a read never answers", async () => {
    await click("#page");
    assert.deepEqual(calls, ["assign http://app.example/search"]);
  });

  it("carries the fragment and scrolls to it once the frames applied", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/item/3"),
    );
    await click("#item");
    assert.deepEqual(calls, [
      "push http://app.example/item/3#reviews",
      "apply {}",
      "replace #reviews",
    ]);
  });

  it("hands the fragment to the browser once content applies, keeping its entry", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/item/3"),
    );
    await click("#item");
    assert.equal(calls.at(-1), "replace #reviews");
    // The browser's fragment navigation left one entry, still the router's.
    assert.equal(entries.length, 2);
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart?x=1"),
    );
    await traverse(-1);
    await traverse(1);
    // Forward replays the entry's kept response: no request for it.
    assert.equal(requests.length, 2);
    assert.deepEqual(applied, ["{}", "{}", "{}"]);
  });

  it("hands a fragment to the browser once its target arrives, before the end", async () => {
    const { document } = dom.window;
    onApply = (frame) =>
      frame === "{b}" &&
      document.body.insertAdjacentHTML("beforeend", "<p id=later>later</p>");
    const stream = streamResponse("http://app.example/item/3");
    responses.push(() => stream.response);
    await click("#to-later");
    stream.send("{a}");
    await tick();
    assert.equal(calls.includes("replace #later"), false);
    stream.send("{b}");
    await tick();
    assert.equal(calls.at(-1), "replace #later");
    stream.send("{c}");
    stream.end();
    await tick();
    // Once per navigation.
    assert.equal(calls.filter((call) => call === "replace #later").length, 1);
  });

  it("hands a fragment with no element target to the browser once content ends", async () => {
    const stream = streamResponse("http://app.example/item/3");
    responses.push(() => stream.response);
    await click("#to-text");
    stream.send("{a}");
    await tick();
    assert.equal(calls.at(-1), "scrollTo 0,0");
    stream.end();
    await tick();
    assert.equal(calls.at(-1), "replace #:~:text=reviews");
  });

  it("leaves a text fragment to the user who scrolled before the end", async () => {
    const stream = streamResponse("http://app.example/item/3");
    responses.push(() => stream.response);
    await click("#to-text");
    stream.send("{a}");
    await tick();
    scrollBy(500);
    stream.end();
    await tick();
    assert.equal(calls.at(-1), "scrollTo 0,0");
  });

  it("leaves the fragment to the user who scrolled", async () => {
    const { document } = dom.window;
    onApply = (frame) =>
      frame === "{b}" &&
      document.body.insertAdjacentHTML("beforeend", "<p id=later>later</p>");
    const stream = streamResponse("http://app.example/item/3");
    responses.push(() => stream.response);
    await click("#to-later");
    stream.send("{a}");
    await tick();
    scrollBy(700);
    stream.send("{b}");
    stream.end();
    await tick();
    assert.equal(calls.includes("replace #later"), false);
  });

  it("commits a held first frame only once it applies", async () => {
    let land!: () => void;
    held = new Promise<void>((resolve) => (land = resolve));
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.deepEqual(calls, []);
    land();
    await tick();
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  it("scrolls to the fragment only once a deferred frame has applied", async () => {
    let settle!: (ok: boolean) => void;
    applyResult = new Promise<boolean>((resolve) => (settle = resolve));
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/item/3"),
    );
    await click("#item");
    assert.deepEqual(calls, [
      "push http://app.example/item/3#reviews",
      "apply {}",
    ]);
    settle(true);
    await tick();
    assert.deepEqual(calls, [
      "push http://app.example/item/3#reviews",
      "apply {}",
      "replace #reviews",
    ]);
  });

  it("scrolls once a frame applies while an earlier one still waits", async () => {
    let settle!: (ok: boolean) => void;
    const deferred = new Promise<boolean>((resolve) => (settle = resolve));
    onApply = (frame) => (applyResult = frame === "{a}" ? deferred : true);
    responses.push(() =>
      withUrl(patchResponse(["{a}", "{b}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.deepEqual(calls.slice(1), [
      "apply {a}",
      "apply {b}",
      "scrollTo 0,0",
    ]);
    settle(true);
    await tick();
    assert.equal(calls.length, 4);
  });

  it("reloads the document when a later frame fails after the commit", async () => {
    applyResult = false;
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "reload",
    ]);
  });

  it("loads a POST result redirected to a fragment of this page when the build changed", async () => {
    responses.push(
      () => withUrl(inBand("/cart?x=1#saved"), "http://app.example/cart!"),
      () =>
        withUrl(
          new Response(null, { status: 412 }),
          "http://app.example/cart!?x=1",
        ),
    );
    await submit("#post");
    assert.deepEqual(
      requests.map((request) => request.method),
      ["POST", "GET"],
    );
    assert.deepEqual(loads(), [
      "assign http://app.example/cart?x=1#saved",
      "reload",
    ]);
  });

  it("reloads a committed fragment when the next frame fails", async () => {
    const stream = streamResponse("http://app.example/item/3!");
    responses.push(() => stream.response);
    await click("#item");
    stream.send("{a}");
    await tick();
    assert.equal(location.href, "http://app.example/item/3#reviews");
    stream.cut();
    await tick();
    assert.equal(calls.at(-1), "reload");
  });

  // A POST that redirected (a 303) has a page to load without posting again.
  it("loads the page a POST redirected to when its patch fails, posting once", async () => {
    applyResult = false;
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?done=1"),
    );
    await submit("#post");
    assert.deepEqual(
      requests.map((request) => request.method),
      ["POST"],
    );
    assert.deepEqual(calls, [
      "push http://app.example/search?done=1",
      "apply {}",
      "reload",
    ]);
  });

  it("treats a stream cut short as no patch", async () => {
    let sent = false;
    responses.push(() =>
      withUrl(
        new Response(
          // A frame arrives, then the connection resets.
          new ReadableStream({
            pull(controller) {
              if (sent) {
                setTimeout(() =>
                  controller.error(new Error("connection reset")),
                );
              } else controller.enqueue(encoder.encode("1\n{}\n"));
              sent = true;
            },
          }),
          { headers: markers },
        ),
        "http://app.example/search",
      ),
    );
    await click("#page");
    assert.deepEqual(calls.at(-1), "reload");
  });

  it("records no entry for a navigation superseded before its first frame", async () => {
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(withUrl(patchResponse(["{}"]), "http://app.example/search"))),
        ),
    );
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/item/3"),
    );
    await click("#page");
    await click("#item");
    release();
    await tick();
    assert.deepEqual(applied, ["{}"]);
    assert.deepEqual(calls, [
      "push http://app.example/item/3#reviews",
      "apply {}",
      "replace #reviews",
    ]);
  });

  it("replaces the entry for a link or GET form to the URL shown", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart?x=1"),
    );
    await click("#self");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=a"),
    );
    await submit("#get", "#go");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=a"),
    );
    await submit("#get", "#go");
    assert.deepEqual(calls, [
      "replace-state http://app.example/cart?x=1",
      "apply {}",
      "scrollTo 0,0",
      "push http://app.example/search?q=a",
      "apply {}",
      "scrollTo 0,0",
      "replace-state http://app.example/search?q=a",
      "apply {}",
      "scrollTo 0,0",
    ]);
    assert.equal(entries.length, 2);
  });

  it("submits a GET form as a page query", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=a"),
    );
    await submit("#get", "#go");
    assert.equal(requests[0].url, "http://app.example/search!?q=a");
    assert.equal(requests[0].method, "GET");
  });

  it("posts a multipart form as its form data, whatever the enctype's case", async () => {
    dom.window.document.body.insertAdjacentHTML(
      "beforeend",
      `<form id=upload method=post enctype="MULTIPART/FORM-DATA" action="/cart"><input name=id value=2></form>`,
    );
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart"),
    );
    await submit("#upload");
    assert.ok(bodies[0] instanceof dom.window.FormData);
  });

  it("patches a read of a handler path, landing where it redirects", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{a:1}"]), "http://app.example/search"),
    );
    await click("#docs");
    responses.push(() =>
      withUrl(patchResponse(["{b:2}"]), "http://app.example/search?v=1"),
    );
    await submit("#docs-get");
    assert.deepEqual(
      requests.map((request) => [
        request.url,
        request.headers.get("x-marko-patch"),
      ]),
      [
        ["http://app.example/docs!", "b1;"],
        ["http://app.example/docs!?v=1", "b1;"],
      ],
    );
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {a:1}",
      "scrollTo 0,0",
      "push http://app.example/search?v=1",
      "apply {b:2}",
      "scrollTo 0,0",
    ]);
  });

  it("loads the document a handler path answers without a patch", async () => {
    responses.push(() =>
      withUrl(
        new Response("{}", { headers: { "content-type": "application/json" } }),
        "http://app.example/docs",
      ),
    );
    await click("#docs");
    assert.deepEqual(calls, ["assign http://app.example/docs"]);
  });

  it("patches a form posted to a handler path, landing where it redirects", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await submit("#docs-post");
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, "http://app.example/docs!");
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  it("resubmits a form posted to a handler path natively when it answers no patch, as a download", async () => {
    responses.push(() =>
      withUrl(
        new Response("a,b", {
          headers: { "content-disposition": "attachment; filename=x.csv" },
        }),
        "http://app.example/docs",
      ),
    );
    await submit("#docs-post");
    await tick();
    assert.equal(requests.length, 1);
    assert.equal(natives(), 1);
    assert.deepEqual(calls, []);
  });

  it("leaves a form to a route answering neither GET nor POST to the browser", async () => {
    await submit("#api-post");
    assert.equal(requests.length, 0);
    assert.equal(natives(), 1);
  });

  it("leaves an external form to the browser", async () => {
    await submit("#docs-ext");
    assert.equal(requests.length, 0);
    assert.equal(natives(), 1);
  });

  it("aborts a superseded mutation's request, as a browser does", async () => {
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(withUrl(patchResponse(["{}"]), "http://app.example/cart"))),
        ),
    );
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await submit("#post");
    assert.equal(requests[0].method, "POST");
    assert.equal(await requests[0].text(), "id=1");
    await click("#page");
    assert.equal(signals[0]!.aborted, true);
    release();
    await tick();
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  it("fetches from the page's origin only, so a redirect elsewhere loads", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.equal(requests[0].mode, "same-origin");
  });

  it("sends a mutation without keepalive, as a browser's navigation", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart"),
    );
    await submit("#post");
    assert.equal(requests[0].keepalive, false);
  });

  it("sends a read at once, superseding a mutation under way", async () => {
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(withUrl(patchResponse(["{post}"]), "http://app.example/cart"))),
        ),
    );
    responses.push(() =>
      withUrl(patchResponse(["{read}"]), "http://app.example/search"),
    );
    await submit("#post");
    await click("#page");
    assert.equal(requests.length, 2);
    release();
    await tick();
    assert.deepEqual(applied, ["{read}"]);
  });

  it("sends a repeated submission again, superseding the one in flight", async () => {
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(withUrl(patchResponse(["{1}"]), "http://app.example/cart"))),
        ),
    );
    responses.push(() =>
      withUrl(patchResponse(["{2}"]), "http://app.example/cart"),
    );
    await submit("#post");
    await submit("#post");
    assert.equal(requests.length, 2);
    release();
    await tick();
    assert.deepEqual(applied, ["{2}"]);
  });

  it("leaves the page as it is when a navigation answers 204 or 205", async () => {
    responses.push(() =>
      withUrl(new Response(null, { status: 204 }), "http://app.example/search"),
    );
    responses.push(() =>
      withUrl(new Response(null, { status: 205 }), "http://app.example/cart"),
    );
    await click("#page");
    await submit("#post");
    assert.equal(requests.length, 2);
    assert.deepEqual(calls, []);
    assert.equal(entries.length, 1);
    assert.deepEqual(
      signals.map((signal) => signal!.aborted),
      [true, true],
    );
  });

  it("stops the replaced request when an abort listener starts a third navigation", async () => {
    const pending = () => new Promise<Response>(() => {});
    responses.push(pending, pending, pending);
    await click("#page");
    signals[0]!.addEventListener("abort", () => void click("#page"));
    await click("#self");
    // The third navigation reaches fetch while the second is still aborting the first.
    assert.deepEqual(
      signals.map((signal) => signal!.aborted),
      [true, false, true],
    );
  });

  it("starts a navigation's patch before stopping the one it replaces", async () => {
    const first = streamResponse("http://app.example/search");
    responses.push(() => first.response);
    responses.push(() =>
      withUrl(patchResponse(["{b}"]), "http://app.example/cart"),
    );
    await click("#page");
    let aborted: boolean | undefined;
    onPatch = () => (aborted = signals[0]!.aborted);
    await click("#self");
    assert.equal(aborted, false);
    assert.equal(signals[0]!.aborted, true);
  });

  it("goes back to the entry shown when a traversal answers 204", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    responses.push(() =>
      withUrl(new Response(null, { status: 204 }), "http://app.example/cart"),
    );
    await traverse(-1);
    await tick();
    assert.deepEqual(calls.slice(3), ["go 1"]);
    assert.equal(loc.href, "http://app.example/search");
    assert.deepEqual(applied, ["{}"]);
  });

  it("takes focus from the link a navigation followed, as a load does", async () => {
    const link = dom.window.document.querySelector<HTMLElement>("#page")!;
    link.focus();
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.equal(dom.window.document.activeElement, dom.window.document.body);
  });

  it("takes focus from the button that submitted a form", async () => {
    const button = dom.window.document.querySelector<HTMLElement>("#go")!;
    button.focus();
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=a"),
    );
    await submit("#get", "#go");
    assert.equal(dom.window.document.activeElement, dom.window.document.body);
  });

  it("leaves focus in a field through a navigation", async () => {
    const { document } = dom.window;
    const field = document.querySelector<HTMLElement>("#get input")!;
    field.focus();
    // Enter in the field submits with the form's default button.
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=a"),
    );
    await submit("#get", "#go");
    assert.equal(document.activeElement, field);
    // A link the app follows, and a traversal.
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.equal(document.activeElement, field);
    await traverse(-1);
    assert.deepEqual(applied, ["{}", "{}", "{}"]);
    assert.equal(document.activeElement, field);
  });

  it("leaves focus in a field over the page's autofocus control", async () => {
    const { document } = dom.window;
    const field = document.querySelector<HTMLElement>("#get input")!;
    field.focus();
    onApply = () =>
      document.body.insertAdjacentHTML("beforeend", "<input autofocus>");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=a"),
    );
    await submit("#get", "#go");
    assert.equal(document.activeElement, field);
  });

  it("focuses the page's autofocus control once, as a document load does", async () => {
    const { document } = dom.window;
    onApply = () =>
      document.body.insertAdjacentHTML("beforeend", "<input autofocus>");
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    const control = document.querySelector<HTMLElement>("input[autofocus]")!;
    assert.equal(document.activeElement, control);
    // Focus the user moves away stays where they put it as content streams on.
    control.blur();
    stream.send("{b}");
    stream.end();
    await tick();
    assert.equal(document.activeElement, document.body);
  });

  it("leaves focus to a fragment's target over an autofocus control", async () => {
    const { document } = dom.window;
    onApply = () =>
      document.body.insertAdjacentHTML("beforeend", "<input autofocus>");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/item/3"),
    );
    await click("#item");
    assert.equal(document.activeElement, document.body);
  });

  // Each frame shows its page: the search page has an autofocus control.
  const showPage = (frame: string) => {
    const { document } = dom.window;
    document.querySelector("[autofocus]")?.remove();
    if (frame === "{search}") {
      document.body.insertAdjacentHTML("beforeend", "<input id=q autofocus>");
    }
  };
  const search = () =>
    withUrl(patchResponse(["{search}"]), "http://app.example/search");
  const cart = () =>
    withUrl(patchResponse(["{cart}"]), "http://app.example/cart?x=1");
  const focusAtDocument = () =>
    dom.window.document.activeElement === dom.window.document.body;

  it("autofocuses nothing on a traversal, as for a replayed page", async () => {
    onApply = showPage;
    responses.push(search);
    await click("#page");
    scrollBy(700);
    responses.push(cart);
    await click("#self");
    await traverse(-1);
    assert.equal(requests.length, 2);
    assert.equal(scrollY, 700);
    assert.ok(focusAtDocument());
  });

  // Shows a frame's content: `{control}` an autofocus control, `{later}` a
  // fragment's target, anything else a paragraph.
  const showFrame = (frame: string) =>
    dom.window.document.body.insertAdjacentHTML(
      "beforeend",
      frame === "{control}"
        ? "<input id=q autofocus>"
        : frame === "{later}"
          ? "<h2 id=later>later</h2>"
          : "<p>more</p>",
    );

  it("waits for a fragment's target to stream in before autofocusing, as a load does", async () => {
    onApply = showFrame;
    const stream = streamResponse("http://app.example/item/3!");
    responses.push(() => stream.response);
    await click("#to-later");
    stream.send("{control}");
    await tick();
    assert.ok(focusAtDocument());
    stream.send("{later}");
    stream.end();
    await tick();
    assert.ok(focusAtDocument());
    assert.ok(calls.includes("replace #later"));
  });

  it("autofocuses once a fragment's page ends without its target", async () => {
    onApply = showFrame;
    const stream = streamResponse("http://app.example/item/3!");
    responses.push(() => stream.response);
    await click("#to-later");
    stream.send("{control}");
    await tick();
    assert.ok(focusAtDocument());
    stream.end();
    await tick();
    assert.equal(
      dom.window.document.activeElement,
      dom.window.document.querySelector("#q"),
    );
  });

  it("scrolls a page into place once a frame changes it, before a later frame of its chunk applies", async () => {
    onApply = showFrame;
    scrollBy(900);
    let release!: (value?: unknown) => void;
    heldFrames["{held}"] = new Promise((r) => (release = r));
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{shown}\n{held}");
    await tick();
    assert.equal(scrollY, 0);
    release();
    stream.end();
    await tick();
    assert.equal(scrollY, 0);
  });

  // The browser starts a navigation away (a link it handles, a download).
  const leave = () =>
    dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
  const loads = () =>
    calls.filter((call) => /^(assign|replace |reload)/.test(call));

  it("leaves the page as it is when the browser stops its response as the page starts leaving", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    leave();
    assert.equal(signals[0]!.aborted, false);
    // Firefox stops the page's loads as the navigation starts.
    stream.cut();
    await tick();
    assert.deepEqual(loads(), []);
    assert.equal(signals[0]!.aborted, true);
  });

  it("streams on past a cancelled prompt, and loads the document on a later cut", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    // An app's prompt kept the page: the response goes on.
    leave();
    stream.send("{b}");
    await tick();
    stream.cut();
    await tick();
    assert.deepEqual(loads(), ["reload"]);
  });

  // The back/forward cache shows the page again as it was left.
  const restore = (persisted: boolean) =>
    dom.window.dispatchEvent(
      new dom.window.PageTransitionEvent("pageshow", { persisted }),
    );

  it("reloads a page the back/forward cache restores after a flush failed as it left", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    leave();
    applyResult = false;
    stream.send("{b}");
    await tick();
    assert.deepEqual(loads(), []);
    restore(false);
    assert.deepEqual(loads(), []);
    restore(true);
    assert.deepEqual(loads(), ["reload"]);
  });

  // A flush fails after the commit, and an app's prompt keeps the page through
  // the document load in its place, or through the leave already under way.
  const failAndStay = async (leaving?: boolean) => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    if (leaving) leave();
    applyResult = false;
    stream.send("{b}");
    await tick();
    applyResult = true;
    calls = [];
  };

  it("loads the document for each link from a page a flush failed on", async () => {
    await failAndStay();
    responses.push(() =>
      withUrl(patchResponse(["{c}"]), "http://app.example/cart?x=1"),
    );
    await click("#self");
    await click("#page");
    assert.equal(requests.length, 1);
    assert.deepEqual(applied, ["{a}", "{b}"]);
    assert.deepEqual(loads(), [
      "assign http://app.example/cart?x=1",
      "assign http://app.example/search",
    ]);
  });

  it("loads the document for a link from a page a flush failed on as it left", async () => {
    await failAndStay(true);
    await click("#self");
    assert.equal(requests.length, 1);
    assert.deepEqual(loads(), ["assign http://app.example/cart?x=1"]);
  });

  it("reloads on a traversal from a page a flush failed on", async () => {
    await failAndStay();
    await traverse(-1);
    assert.equal(requests.length, 1);
    assert.deepEqual(loads(), ["reload"]);
  });

  it("reloads on a traversal within the document from a page a flush failed on as it left", async () => {
    await failAndStay(true);
    await fragment("#reviews");
    await traverse(-1);
    assert.equal(requests.length, 1);
    assert.deepEqual(loads(), ["reload"]);
  });

  it("leaves a form to the browser on a page a flush failed on", async () => {
    await failAndStay();
    await submit("#post");
    assert.equal(requests.length, 1);
    assert.equal(natives(), 1);
  });

  it("keeps a page the back/forward cache restores after its response ended", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    restore(true);
    assert.deepEqual(loads(), []);
  });

  it("reloads a page the back/forward cache restores after leaving cut its response", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    leave();
    // Hiding the page stops its response, which reports nothing.
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.ok(signals[0]!.aborted);
    assert.deepEqual(loads(), []);
    restore(true);
    assert.deepEqual(loads(), ["reload"]);
  });

  it("does not load a document for a read stopped by pagehide", async () => {
    let reject!: (error: unknown) => void;
    responses.push(() => new Promise<Response>((_, r) => (reject = r)));
    await click("#page");
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.equal(signals[0]!.aborted, true);
    reject(new TypeError("network"));
    await tick();
    assert.deepEqual(loads(), []);
  });

  it("keeps a pending POST alive on pagehide", async () => {
    responses.push(() => new Promise<Response>(() => {}));
    await submit("#post");
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    assert.equal(signals[0]!.aborted, false);
  });

  it("leaves the page as it is when the browser stops a read before its response", async () => {
    let reject!: (error: unknown) => void;
    responses.push(() => new Promise<Response>((_, r) => (reject = r)));
    await click("#page");
    leave();
    reject(new TypeError("network"));
    await tick();
    assert.deepEqual(loads(), []);
  });

  it("patches on from a page that stayed as it left through a failure before the commit", async () => {
    let reject!: (error: unknown) => void;
    responses.push(() => new Promise<Response>((_, r) => (reject = r)));
    await click("#page");
    leave();
    reject(new TypeError("network"));
    await tick();
    responses.push(() =>
      withUrl(patchResponse(["{c}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.deepEqual(applied, ["{c}"]);
    assert.deepEqual(loads(), []);
  });

  it("patches on from a page whose response a failed mutation stopped", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    // The mutation stops the shown page's response, then its request fails.
    await submit("#post");
    assert.ok(signals[0]!.aborted);
    responses.push(() =>
      withUrl(patchResponse(["{c}"]), "http://app.example/cart?x=1"),
    );
    await click("#self");
    assert.deepEqual(applied, ["{a}", "{c}"]);
    assert.deepEqual(loads(), []);
  });

  it("sends a changed submission, superseding the one in flight", async () => {
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(withUrl(patchResponse(["{1}"]), "http://app.example/cart"))),
        ),
    );
    responses.push(() =>
      withUrl(patchResponse(["{2}"]), "http://app.example/cart"),
    );
    await submit("#post");
    dom.window.document.querySelector<HTMLInputElement>("#post input")!.value =
      "2";
    await submit("#post");
    release();
    await tick();
    assert.deepEqual(
      await Promise.all(requests.map((request) => request.text())),
      ["id=1", "id=2"],
    );
    assert.deepEqual(applied, ["{2}"]);
  });

  it("resets no submitted form itself, leaving that to marko's patch", async () => {
    const resets = countResets("#post");
    type("#post input", "typed");
    type("#get [name=q]", "b");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart"),
    );
    await submit("#post");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=b"),
    );
    await submit("#get");
    assert.equal(field("#post input").value, "typed");
    assert.equal(field("#get [name=q]").value, "b");
    assert.equal(resets.all, 0);
  });

  it("leaves a submit its form's own listener prevented to the page", async () => {
    field("#post").addEventListener("submit", (ev) => ev.preventDefault());
    await submit("#post");
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, []);
  });

  it("leaves a submit a later document listener prevented to the page", async () => {
    dom.window.document.addEventListener("submit", (ev) => ev.preventDefault());
    await submit("#post");
    await submit("#get");
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, []);
  });

  it("leaves a link click a later document listener prevented to the page", async () => {
    dom.window.document.addEventListener("click", (ev) => ev.preventDefault());
    await click("#page");
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, []);
  });

  it("starts a submit's patch in its dispatch, once the page's handlers ran", async () => {
    const seen: (string | undefined)[] = [];
    dom.window.document.addEventListener("submit", () => seen.push("page"));
    onPatch = () => seen.push((dom.window as any).event?.type);
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart"),
    );
    await submit("#post");
    assert.deepEqual(seen, ["page", "submit"]);
  });

  it("commits past the app's own history changes as focus leaves", async () => {
    const form = dom.window.document.querySelector("#post") as HTMLFormElement;
    const button = form.querySelector("button")!;
    button.addEventListener("blur", () => {
      history.replaceState(history.state, "", "?draft=1");
      location.replace("#top");
    });
    button.focus();
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart"),
    );
    await submit("#post", "button");
    assert.equal(requests.length, 1);
    assert.deepEqual(calls, [
      "replace-state ?draft=1",
      "replace #top",
      "push http://app.example/cart",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  it("returns to the shown entry after a fragment made on commit and a 204 traversal", async () => {
    const form = dom.window.document.querySelector("#post") as HTMLFormElement;
    const button = form.querySelector("button")!;
    button.addEventListener("blur", () => {
      history.replaceState(history.state, "", "?draft=1");
      void fragment("#top");
    });
    button.focus();
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/cart"),
    );
    await submit("#post", "button");
    responses.push(() =>
      withUrl(
        new Response(null, { status: 204 }),
        "http://app.example/cart?draft=1",
      ),
    );
    await traverse(-1);
    await tick();
    assert.equal(loc.href, "http://app.example/cart");
    assert.equal(requests.length, 2);
  });

  it("leaves a 204 re-sync of the shown entry in place", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    responses.push(() => new Promise<Response>(() => {}));
    await traverse(-1);
    responses.push(() =>
      withUrl(new Response(null, { status: 204 }), "http://app.example/search"),
    );
    await traverse(1);
    await tick();
    assert.equal(loc.href, "http://app.example/search");
    assert.ok(!calls.some((call) => /^(go |reload)/.test(call)));
  });

  it("resets no form on a link navigation, so its fields keep what they show", async () => {
    const resets = countResets("#post");
    type("#post input", "2");
    onApply = () => {
      writeDefault("#post input", "3");
      writeDefault("#get [name=q]", "c");
    };
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=c"),
    );
    await click("#page");
    assert.equal(field("#post input").defaultValue, "3");
    assert.equal(field("#post input").value, "2");
    assert.equal(field("#get [name=q]").defaultValue, "c");
    assert.equal(field("#get [name=q]").value, "a");
    assert.equal(resets.all, 0);
  });

  it("leaves a posted comment's text to marko's patch as its streamed page lands", async () => {
    field("#post").insertAdjacentHTML(
      "beforeend",
      `<textarea id=text name=text></textarea>`,
    );
    type("#text", "hello");
    const stream = streamResponse("http://app.example/cart");
    responses.push(() => stream.response);
    await submit("#post");
    stream.send("{1}");
    await tick();
    assert.equal(field("#text").value, "hello");
    stream.send("{2}");
    stream.end();
    await tick();
    assert.equal(field("#text").value, "hello");
  });

  it("leaves to marko's patch what is typed into a search-as-you-type box after its request started", async () => {
    // The app submits the box itself, debounced, as the user types.
    onApply = (frame) => frame === "{2}" && writeDefault("#get [name=q]", "ab");
    const stream = streamResponse("http://app.example/search?q=ab");
    responses.push(() => stream.response);
    type("#get [name=q]", "ab");
    await submit("#get");
    stream.send("{1}");
    await tick();
    type("#get [name=q]", "abc");
    stream.send("{2}");
    stream.end();
    await tick();
    assert.equal(field("#get [name=q]").value, "abc");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search?q=abc"),
    );
    await submit("#get");
    assert.equal(requests[1].url, "http://app.example/search!?q=abc");
  });

  it("never sends a mutation again when its request fails, leaving the page", async () => {
    // The server may have run it: a redirect elsewhere fails the fetch too.
    await submit("#post");
    assert.equal(natives(), 0);
    assert.deepEqual(calls, []);
    assert.equal(signals[0]!.aborted, true);
    // The failed navigation ended, so the next one runs as usual.
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "scrollTo 0,0",
    ]);
  });

  it("loads a GET form's document when its request fails", async () => {
    await submit("#get");
    assert.equal(natives(), 0);
    assert.deepEqual(calls, ["assign http://app.example/search?q=a"]);
    assert.equal(signals[0]!.aborted, true);
  });

  it("loads where the server answers a redirect elsewhere in-band", async () => {
    responses.push(() =>
      withUrl(
        inBand("https://pay.example/checkout"),
        "http://app.example/cart",
      ),
    );
    await submit("#post");
    assert.equal(natives(), 0);
    assert.deepEqual(calls, ["assign https://pay.example/checkout"]);
    assert.equal(signals[0]!.aborted, true);
  });

  // An async job's handler can answer 202 with where its status will be, which loads
  // as run's in-band answer does: an http(s) location, else where the POST landed.
  it("loads the location a handler's own 202 to a POST names", async () => {
    for (const location of [
      "http://app.example/jobs/1",
      "javascript:window.x=1",
    ]) {
      responses.push(() =>
        withUrl(
          new Response("queued", { status: 202, headers: { location } }),
          "http://app.example/cart",
        ),
      );
      await submit("#post");
    }
    assert.deepEqual(calls, [
      "assign http://app.example/jobs/1",
      "assign http://app.example/cart",
    ]);
  });

  // Run answers every redirect in-band; one to a route of this origin patches as the
  // same navigation, which records one entry.
  it("patches the page a POST's in-band redirect names, with a GET, as one navigation", async () => {
    responses.push(() =>
      withUrl(
        inBand("http://app.example/item/3#reviews"),
        "http://app.example/cart!",
      ),
    );
    responses.push(() =>
      withUrl(patchResponse(["{item}"]), "http://app.example/item/3!"),
    );
    await submit("#post");
    await tick();
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.url}`),
      ["POST http://app.example/cart!", "GET http://app.example/item/3!"],
    );
    assert.deepEqual(applied, ["{item}"]);
    assert.deepEqual(
      calls.filter((call) => /^(push|replace-state|assign)/.test(call)),
      ["push http://app.example/item/3#reviews"],
    );
  });

  it("follows a chain of in-band redirects as one navigation", async () => {
    responses.push(() =>
      withUrl(inBand("http://app.example/docs"), "http://app.example/search!"),
    );
    responses.push(() =>
      withUrl(inBand("http://app.example/blog/"), "http://app.example/docs!"),
    );
    responses.push(() =>
      withUrl(patchResponse(["{blog}"]), "http://app.example/blog/!"),
    );
    await click("#page");
    await tick();
    assert.deepEqual(
      requests.map((request) => request.url),
      [
        "http://app.example/search!",
        "http://app.example/docs!",
        "http://app.example/blog/!",
      ],
    );
    assert.deepEqual(applied, ["{blog}"]);
    assert.deepEqual(
      calls.filter((call) => /^(push|assign)/.test(call)),
      ["push http://app.example/blog/"],
    );
  });

  // A misconfigured redirect loop stops as a browser's would, with its own error page.
  it("loads the location natively after 20 in-band redirects in one navigation", async () => {
    for (let i = 0; i < 25; i++) {
      const [from, to] = i % 2 ? ["docs", "search"] : ["search", "docs"];
      responses.push(() =>
        withUrl(
          inBand(`http://app.example/${to}`),
          `http://app.example/${from}!`,
        ),
      );
    }
    await click("#page");
    await tick();
    assert.equal(requests.length, 20);
    assert.deepEqual(applied, []);
    assert.deepEqual(calls, ["assign http://app.example/search"]);
  });

  it("loads an in-band redirect to a URL of this origin that no route takes", async () => {
    responses.push(() =>
      withUrl(
        inBand("http://app.example/elsewhere"),
        "http://app.example/cart!",
      ),
    );
    await submit("#post");
    assert.equal(requests.length, 1);
    assert.deepEqual(calls, ["assign http://app.example/elsewhere"]);
  });

  it("loads only an http(s) location from the server's in-band answer", async () => {
    responses.push(() =>
      withUrl(inBand("javascript:window.x=1"), "http://app.example/cart"),
    );
    await submit("#post");
    assert.deepEqual(calls, ["assign http://app.example/cart"]);
  });

  // A precondition failure, run's refusal of another build or a handler's own, applied nothing.
  it("resubmits a form natively on a 412", async () => {
    responses.push(() => withUrl(stale(), "http://app.example/cart"));
    await submit("#post");
    await tick();
    assert.equal(natives(), 1);
    assert.deepEqual(calls, []);
  });

  it("resubmits a form natively without a submitter the page removed", async () => {
    responses.push(() => {
      // The page swaps its button out while the request is under way.
      field("#post button").remove();
      return withUrl(stale(), "http://app.example/cart");
    });
    await submit("#post", "button");
    assert.equal(natives(), 1);
    assert.equal(submitted.at(-1)!.submitter, null);
    assert.deepEqual(calls, []);
  });

  // The browser's submission is the submit the page already handled, so its handlers run once.
  it("runs the page's submit handlers once for a form it resubmits natively", async () => {
    const runs: string[] = [];
    dom.window.addEventListener(
      "submit",
      () => runs.push("window capture"),
      true,
    );
    // Marko's delegated handlers listen at the document's capture phase.
    dom.window.document.addEventListener(
      "submit",
      () => runs.push("document"),
      true,
    );
    field("#post").addEventListener("submit", () => runs.push("form"));
    dom.window.addEventListener("submit", () => runs.push("window"));
    responses.push(() => withUrl(stale(), "http://app.example/cart"));
    await submit("#post", "button");
    assert.deepEqual(runs, ["window capture", "document", "form", "window"]);
    assert.equal(natives(), 1);
    assert.equal(submitted.at(-1)!.submitter, field("#post button"));
  });

  it("restores a traversed entry once its content applies, both ways", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    scrollBy(2500);
    responses.push(() =>
      withUrl(patchResponse(["{back}"]), "http://app.example/cart?x=1"),
    );
    await traverse(-1);
    assert.equal(requests[1].url, "http://app.example/cart!?x=1");
    // Forward replays the entry's kept response.
    await traverse(1);
    assert.equal(requests.length, 2);
    assert.deepEqual(calls, [
      "push http://app.example/search",
      "apply {}",
      "scrollTo 0,0",
      "apply {back}",
      "scrollTo 0,40",
      "apply {}",
      "scrollTo 0,2500",
    ]);
  });

  it("keeps restoring as frames grow the page, until it lands", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    maxScroll = 10;
    onApply = (frame) => frame === "{more}" && (maxScroll = 100);
    responses.push(() =>
      withUrl(
        patchResponse(["{short}", "{more}", "{last}"]),
        "http://app.example/cart?x=1",
      ),
    );
    await traverse(-1);
    assert.deepEqual(calls.slice(3), [
      "apply {short}",
      "scrollTo 0,40",
      "apply {more}",
      "scrollTo 0,40",
      "apply {last}",
    ]);
  });

  it("stops restoring once the user scrolls", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    maxScroll = 10;
    onApply = (frame) => frame === "{more}" && ((maxScroll = 100), scrollBy(5));
    responses.push(() =>
      withUrl(
        patchResponse(["{short}", "{more}"]),
        "http://app.example/cart?x=1",
      ),
    );
    await traverse(-1);
    assert.deepEqual(calls.slice(3), [
      "apply {short}",
      "scrollTo 0,40",
      "apply {more}",
    ]);
  });

  it("holds scroll anchoring off until a restore lands", async () => {
    const { style } = dom.window.document.documentElement;
    scrollBy(800);
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    maxScroll = 300;
    // Content growing above the viewport moves it, as scroll anchoring does.
    onApply = (frame) => {
      calls.push(`anchor ${style.overflowAnchor || "auto"}`);
      if (frame === "{grow}") {
        maxScroll = 1000;
        if (style.overflowAnchor !== "none") scrollBy(scrollY + 400);
      }
    };
    responses.push(() =>
      withUrl(
        patchResponse(["{short}", "{grow}", "{last}"]),
        "http://app.example/cart?x=1",
      ),
    );
    await traverse(-1);
    assert.deepEqual(calls.slice(3), [
      "apply {short}",
      "anchor auto",
      "scrollTo 0,800",
      "apply {grow}",
      "anchor none",
      "scrollTo 0,800",
      "apply {last}",
      "anchor auto",
    ]);
    assert.equal(scrollY, 800);
  });

  it("gives scroll anchoring back when the browser stops a restore as the page starts leaving", async () => {
    const { style } = dom.window.document.documentElement;
    scrollBy(800);
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    maxScroll = 300;
    const stream = streamResponse("http://app.example/cart?x=1");
    responses.push(() => stream.response);
    await traverse(-1);
    stream.send("{short}");
    await tick();
    assert.equal(style.overflowAnchor, "none");
    leave();
    stream.cut();
    await tick();
    assert.equal(style.overflowAnchor, "");
    assert.deepEqual(loads(), []);
  });

  it("gives scroll anchoring back once the frames end short of a restore", async () => {
    const { style } = dom.window.document.documentElement;
    style.overflowAnchor = "auto";
    scrollBy(800);
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    maxScroll = 300;
    onApply = () => calls.push(`anchor ${style.overflowAnchor}`);
    responses.push(() =>
      withUrl(patchResponse(["{a}", "{b}"]), "http://app.example/cart?x=1"),
    );
    await traverse(-1);
    assert.deepEqual(calls.slice(3), [
      "apply {a}",
      "anchor auto",
      "scrollTo 0,800",
      "apply {b}",
      "anchor none",
      "scrollTo 0,800",
    ]);
    assert.equal(style.overflowAnchor, "auto");
  });

  it("restores a fragment entry of the page without a request", async () => {
    await fragment("#reviews");
    // The browser scrolls to a new fragment itself.
    assert.deepEqual(calls, []);
    scrollBy(900);
    await traverse(-1);
    await traverse(1);
    assert.equal(requests.length, 0);
    assert.deepEqual(calls, ["scrollTo 0,40", "scrollTo 0,900"]);
  });

  it("keeps where an entry was when the browser scrolls to a new fragment before its popstate", async () => {
    scrollBy(300);
    // Firefox's order: the scroll to the target, popstate, then the scroll's report.
    entries.splice(++index, Infinity, {
      url: new URL("#reviews", loc.href).href,
      state: null,
    });
    loc.href = entries[index].url;
    (globalThis as any).scrollY = 2000;
    dom.window.dispatchEvent(new dom.window.PopStateEvent("popstate"));
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    await tick();
    await traverse(-1);
    assert.equal(scrollY, 300);
    await traverse(1);
    assert.equal(scrollY, 2000);
  });

  it("saves where a traversal leaves the page before the browser reports the scroll", async () => {
    await fragment("#reviews");
    (globalThis as any).scrollY = 900;
    await traverse(-1);
    await traverse(1);
    assert.equal(scrollY, 900);
  });

  it("streams the shown page on through a fragment traversal back to it", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    await fragment("#reviews");
    await traverse(-1);
    stream.send("{b}");
    stream.end();
    await tick();
    assert.deepEqual(applied, ["{a}", "{b}"]);
    assert.equal(requests.length, 1);
  });

  it("re-syncs the shown page when back then forward cut its response", async () => {
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{a}");
    await tick();
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(
                withUrl(
                  patchResponse(["{back}"]),
                  "http://app.example/cart?x=1",
                ),
              )),
        ),
    );
    await traverse(-1);
    responses.push(() =>
      withUrl(patchResponse(["{again}"]), "http://app.example/search"),
    );
    await traverse(1);
    release();
    await tick();
    assert.deepEqual(
      requests.map((request) => request.url),
      [
        "http://app.example/search!",
        "http://app.example/cart!?x=1",
        "http://app.example/search!",
      ],
    );
    assert.deepEqual(applied, ["{a}", "{again}"]);
    // The re-sync is a traversal: it records no entry.
    assert.deepEqual(
      calls.filter((call) => /^(push|replace)/.test(call)),
      ["push http://app.example/search"],
    );
  });

  it("replays a kept entry's response on a traversal, sending no request", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search"),
    );
    await click("#page");
    responses.push(() =>
      withUrl(patchResponse(["{c}"]), "http://app.example/cart?x=1"),
    );
    await click("#self");
    // An ended request is never aborted: a browser errors its kept copy then.
    assert.equal(signals[0]!.aborted, false);
    await traverse(-1);
    assert.equal(requests.length, 2);
    assert.deepEqual(applied, ["{s}", "{c}", "{s}"]);
    // Marko keeps the page's newer token through a replay.
    assert.deepEqual(replays, [undefined, undefined, 1]);
  });

  it("goes back to the page a form posted from at the same URL", async () => {
    dom.window.document.body.insertAdjacentHTML(
      "beforeend",
      `<form id=here method=post action="/cart?x=1"><button>h</button></form>`,
    );
    responses.push(() =>
      withUrl(patchResponse(["{posted}"]), "http://app.example/cart?x=1"),
    );
    await submit("#here");
    responses.push(() =>
      withUrl(patchResponse(["{form}"]), "http://app.example/cart?x=1"),
    );
    await traverse(-1);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].method, "GET");
    assert.deepEqual(applied, ["{posted}", "{form}"]);
    // Forward again shows the posted page, as a back/forward cache would.
    await traverse(1);
    assert.equal(requests.length, 2);
    assert.deepEqual(applied, ["{posted}", "{form}", "{posted}"]);
  });

  it("restores a fragment of a POST result after leaving the document", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{post}"]), "http://app.example/cart!"),
    );
    await submit("#post");
    await fragment("#reviews");
    scrollBy(220);
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
    );
    await click("#page");
    responses.push(() =>
      withUrl(patchResponse(["{get}"]), "http://app.example/cart!"),
    );
    await traverse(-1);
    assert.equal(loc.href, "http://app.example/cart#reviews");
    assert.equal(scrollY, 220);
    assert.deepEqual(applied, ["{post}", "{s}", "{post}"]);
    assert.equal(requests.length, 2);
    await traverse(-1);
    assert.deepEqual(applied, ["{post}", "{s}", "{post}"]);
    assert.equal(loc.hash, "");
  });

  it("restores a fragment made while the response was streaming", async () => {
    const stream = streamResponse("http://app.example/search!");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{head}");
    await tick();
    await fragment("#reviews");
    stream.send("{tail}");
    stream.end();
    await tick();
    responses.push(() =>
      withUrl(patchResponse(["{cart}"]), "http://app.example/cart!?x=1"),
    );
    await click("#self");
    responses.push(() =>
      withUrl(patchResponse(["{get}"]), "http://app.example/search!"),
    );
    await traverse(-1);
    assert.deepEqual(applied, [
      "{head}",
      "{tail}",
      "{cart}",
      "{head}",
      "{tail}",
    ]);
    assert.equal(requests.length, 2);
  });
  it("keeps the previous scroll position after Forward and a push following a reload", async () => {
    // The reloaded router knows the current entry. The browser also knows a forward entry.
    entries.push({ url: "http://app.example/docs", state: { k: 9, d: 10 } });
    const page = (path: string) =>
      responses.push(() =>
        withUrl(patchResponse(["{}"]), "http://app.example" + path),
      );
    scrollBy(700);
    page("/docs");
    await traverse(1);
    page("/search");
    await click("#page");
    // The forward entry's page is kept.
    await traverse(-1);
    assert.equal(requests.length, 2);
    page("/cart?x=1");
    await traverse(-1);
    assert.equal(loc.pathname, "/cart");
    assert.equal(scrollY, 700);
  });

  it("keeps a posted document when a push replaces its forward fragments", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{post}"]), "http://app.example/cart!"),
    );
    await submit("#post");
    await fragment("#a");
    await fragment("#b");
    await traverse(-2);
    const discarded = entries
      .slice(index + 1)
      .map(({ state }) => (state as { k: number }).k);
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
    );
    await click("#page");
    await traverse(-1);
    assert.deepEqual(applied, ["{post}", "{s}", "{post}"]);
    assert.equal(requests.length, 2);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    const saved = JSON.parse(sessionStorage.$MR);
    for (const key of discarded) assert.ok(!(key in saved));
    assert.ok(history.state.k in saved);
  });

  it("keeps a fragment's document when a read replaces its first entry", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
    );
    await click("#page");
    await fragment("#reviews");
    await traverse(-1);
    responses.push(() =>
      withUrl(patchResponse(["{new}"]), "http://app.example/search!"),
    );
    await click("#page");
    await traverse(1);
    await traverse(-1);
    assert.deepEqual(applied, ["{s}", "{new}", "{s}", "{new}"]);
    assert.equal(requests.length, 2);
  });

  it("fetches an unkeyed traversal to a different URL from a kept page", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
    );
    await click("#page");
    history.pushState(null, "", "/api/x");
    history.pushState(null, "", "/api/y");
    responses.push(() =>
      withUrl(patchResponse(["{x}"]), "http://app.example/api/x!"),
    );
    await traverse(-1);
    assert.deepEqual(applied, ["{s}", "{x}"]);
    assert.equal(loc.pathname, "/api/x");
  });

  it("replays the entry a mutation landed on, as a browser restores it", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{post}"]), "http://app.example/cart"),
    );
    await submit("#post");
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search"),
    );
    await click("#page");
    await traverse(-1);
    assert.equal(requests.length, 2);
    assert.deepEqual(applied, ["{post}", "{s}", "{post}"]);
  });

  for (const [outcome, answer] of [
    ["answers an empty 500", () => new Response(null, { status: 500 })],
    ["answers 204", () => new Response(null, { status: 204 })],
    ["answers 205", () => new Response(null, { status: 205 })],
    ["is still pending", () => new Promise<Response>(() => {})],
    ["fails on the network", () => Promise.reject(new TypeError("network"))],
    [
      "returns a download",
      () =>
        new Response("a,b", {
          headers: {
            "content-type": "text/csv",
            "content-disposition": "attachment",
          },
        }),
    ],
  ] as const) {
    it(`reuses the previous entry on Back when a POST ${outcome}`, async () => {
      responses.push(() =>
        withUrl(patchResponse(["{old}"]), "http://app.example/search!"),
      );
      await click("#page");
      responses.push(() =>
        withUrl(patchResponse(["{cart}"]), "http://app.example/cart!?x=1"),
      );
      await click("#self");
      responses.push(async () =>
        withUrl(await answer(), "http://app.example/cart!"),
      );
      await submit("#post");
      responses.push(() =>
        withUrl(patchResponse(["{fresh}"]), "http://app.example/search!"),
      );
      await traverse(-1);
      assert.equal(requests.length, 3);
      assert.deepEqual(applied, ["{old}", "{cart}", "{old}"]);
    });
  }

  for (const outcome of [
    "direct response",
    "fetch redirect",
    "in-band redirect",
  ]) {
    it(`restores both sides of a POST on Back and Forward (${outcome})`, async () => {
      responses.push(() =>
        withUrl(patchResponse(["{list}"]), "http://app.example/search!"),
      );
      await click("#page");
      scrollBy(320);
      if (outcome === "in-band redirect") {
        responses.push(() => withUrl(inBand("/"), "http://app.example/cart!"));
      }
      responses.push(() => {
        const result = withUrl(
          patchResponse(["{saved}"]),
          outcome === "direct response"
            ? "http://app.example/cart!"
            : "http://app.example/!",
        );
        return outcome === "fetch redirect"
          ? Object.defineProperty(result, "redirected", { value: true })
          : result;
      });
      await submit("#post");
      scrollBy(70);
      await traverse(-1);
      assert.equal(scrollY, 320);
      await traverse(1);
      assert.equal(scrollY, 70);
      assert.deepEqual(
        requests.map((request) => request.method),
        outcome === "in-band redirect"
          ? ["GET", "POST", "GET"]
          : ["GET", "POST"],
      );
      assert.deepEqual(applied, ["{list}", "{saved}", "{list}", "{saved}"]);
    });
  }

  it("fetches a traversal to an entry it did not keep whole", async () => {
    // The document's own entry was never a response.
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search"),
    );
    await click("#page");
    // A response cut by the next navigation is not kept.
    const stream = streamResponse("http://app.example/cart?x=1");
    responses.push(() => stream.response);
    await click("#self");
    stream.send("{cut}");
    await tick();
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search"),
    );
    await click("#page");
    for (const url of ["/cart?x=1", "/cart?x=1"]) {
      responses.push(() =>
        withUrl(patchResponse(["{again}"]), "http://app.example" + url),
      );
    }
    // To the cut entry, then the document's.
    await traverse(-1);
    await traverse(-2);
    assert.deepEqual(replays.slice(3), [undefined, undefined]);
    assert.equal(requests.length, 5);
  });

  it("keeps the last ten entries' responses", async () => {
    for (let i = 1; i <= 11; i++) {
      const url = i % 2 ? "/search" : "/cart?x=1";
      responses.push(() =>
        withUrl(patchResponse([`{${i}}`]), "http://app.example" + url),
      );
      await click(i % 2 ? "#page" : "#self");
    }
    await traverse(-9);
    assert.equal(requests.length, 11);
    assert.equal(applied.at(-1), "{2}");
    responses.push(() =>
      withUrl(patchResponse(["{fresh}"]), "http://app.example/search"),
    );
    await traverse(-1);
    assert.equal(requests.length, 12);
    assert.equal(applied.at(-1), "{fresh}");
  });

  it("drops the kept responses of the entries a push discards", async () => {
    for (let i = 1; i <= 10; i++) {
      const url = i % 2 ? "/search" : "/cart?x=1";
      responses.push(() =>
        withUrl(patchResponse([`{${i}}`]), "http://app.example" + url),
      );
      await click(i % 2 ? "#page" : "#self");
    }
    // Back to entry 9, then a push that discards entry 10: entry 1 stays
    // kept, as only ten are.
    await traverse(-1);
    responses.push(() =>
      withUrl(patchResponse(["{item}"]), "http://app.example/item/3"),
    );
    await click("#item");
    await traverse(-9);
    assert.equal(requests.length, 11);
    assert.equal(applied.at(-1), "{1}");
  });

  it("keeps only a replaced entry's new response", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search"),
    );
    await click("#page");
    // The same URL again replaces the entry; its response is then cut.
    const stream = streamResponse("http://app.example/search");
    responses.push(() => stream.response);
    await click("#page");
    stream.send("{s2}");
    await tick();
    responses.push(() =>
      withUrl(patchResponse(["{c}"]), "http://app.example/cart?x=1"),
    );
    await click("#self");
    responses.push(() =>
      withUrl(patchResponse(["{fresh}"]), "http://app.example/search"),
    );
    await traverse(-1);
    assert.equal(requests.length, 4);
    assert.equal(applied.at(-1), "{fresh}");
  });

  it("stops a replay that a later navigation supersedes", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search"),
    );
    await click("#page");
    responses.push(() =>
      withUrl(patchResponse(["{c}"]), "http://app.example/cart?x=1"),
    );
    await click("#self");
    let land!: () => void;
    held = new Promise<void>((resolve) => (land = resolve));
    await traverse(-1);
    responses.push(() =>
      withUrl(patchResponse(["{i}"]), "http://app.example/item/3"),
    );
    await click("#item");
    land();
    await tick();
    assert.deepEqual(applied, ["{s}", "{c}", "{i}"]);
  });

  it("requests a traversal to another document's entry, wherever it points", async () => {
    // Only app code pushes an entry the router does not serve.
    history.pushState(null, "", "/api/x");
    await traverse(-1);
    responses.push(() =>
      withUrl(
        new Response("{}", { headers: { "content-type": "application/json" } }),
        "http://app.example/api/x",
      ),
    );
    await traverse(1);
    assert.equal(requests[0].url, "http://app.example/api/x!");
    assert.equal(calls.at(-1), "reload");
  });

  it("requests a traversal to another document's entry after a 204 ended a navigation", async () => {
    responses.push(() =>
      withUrl(new Response(null, { status: 204 }), "http://app.example/search"),
    );
    await click("#page");
    // Only app code pushes an entry the router does not serve.
    history.pushState(null, "", "/api/x");
    history.pushState(null, "", "/api/y");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/api/x"),
    );
    await traverse(-1);
    assert.equal(requests[1]?.url, "http://app.example/api/x!");
  });

  it("requests a traversal to another page after a POST downloads a file", async () => {
    responses.push(() =>
      withUrl(new Response("download"), "http://app.example/cart"),
    );
    await submit("#post");
    assert.equal(natives(), 1);
    history.pushState(null, "", "/api/x");
    history.pushState(null, "", "/api/y");
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/api/x"),
    );
    await traverse(-1);
    assert.equal(requests[1]?.url, "http://app.example/api/x!");
  });

  it("ignores a late 204 after another traversal superseded it", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
    );
    await click("#page");
    await fragment("#reviews");
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>((resolve) => {
          release = () =>
            resolve(
              withUrl(
                new Response(null, { status: 204 }),
                "http://app.example/cart!?x=1",
              ),
            );
        }),
    );
    await traverse(-2);
    await traverse(1);
    release();
    await tick();
    assert.ok(!calls.some((call) => call.startsWith("go ")));
    assert.equal(loc.href, "http://app.example/search");
  });

  it("submits for the page shown while a traversal is pending", async () => {
    field("#post").removeAttribute("action");
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Promise<Response>(() => {}),
      () => withUrl(patchResponse(["{p}"]), "http://app.example/search!"),
    );
    await click("#page");
    await traverse(-1);
    let at = "";
    field("#post").addEventListener("submit", () => (at = loc.href));
    await submit("#post");
    assert.equal(at, "http://app.example/search");
    assert.equal(signals[1]!.aborted, true);
    assert.equal(requests[2]?.method, "POST");
    assert.equal(requests[2]?.url, "http://app.example/search!");
    assert.deepEqual(applied, ["{s}", "{p}"]);
    // Back then leads to the page the form was on, as in a browser.
    await traverse(-1);
    assert.equal(loc.href, "http://app.example/search");
  });

  it("keeps the page shown in history when a link supersedes a traversal", async () => {
    field("#post").removeAttribute("action");
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Promise<Response>(() => {}),
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    await traverse(-1);
    await click("#item");
    assert.equal(requests[2]?.url, "http://app.example/item/3!");
    assert.deepEqual(
      entries.map((e) => e.url),
      ["http://app.example/cart?x=1", "http://app.example/search"],
    );
    assert.equal(loc.href, "http://app.example/search");
    await submit("#post");
    assert.equal(requests[3]?.url, "http://app.example/search!");
  });

  it("submits for the page shown after a fragment during a traversal", async () => {
    field("#post").removeAttribute("action");
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Promise<Response>(() => {}),
      () => new Promise<Response>(() => {}),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    await traverse(-1);
    // Only app code reaches a fragment of the URL traversed to.
    await fragment("#top");
    await submit("#post");
    assert.equal(requests[3]?.url, "http://app.example/search!");
    assert.equal(loc.href, "http://app.example/search");
    responses.push(() => new Response(null, { status: 204 }));
    await traverse(-1);
    await tick();
    assert.equal(calls.at(-1), "go 1");
    assert.equal(loc.href, "http://app.example/search");
  });

  it("submits for the page shown after an unknown entry answers 204", async () => {
    field("#post").removeAttribute("action");
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    // An entry from before a reload is not among those this document knows.
    entries[0].state = { k: 2, d: 3 };
    await traverse(-1);
    assert.equal(loc.href, "http://app.example/cart?x=1");
    await submit("#post");
    assert.equal(requests[2]?.url, "http://app.example/search!");
    assert.equal(loc.href, "http://app.example/search");
  });

  it("counts from where a superseded traversal left history", async () => {
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => withUrl(patchResponse(["{i}"]), "http://app.example/item/3!"),
      () => new Promise<Response>(() => {}),
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    await click("#item");
    await traverse(-2);
    await submit("#post");
    // The page shown is now the entry after the one the traversal reached.
    assert.deepEqual(
      entries.map((e) => e.url),
      ["http://app.example/cart?x=1", "http://app.example/item/3#reviews"],
    );
    await traverse(-1);
    await tick();
    assert.equal(calls.at(-1), "go 1");
    assert.equal(loc.href, "http://app.example/item/3#reviews");
  });

  it("replays the page shown after a link superseded a traversal", async () => {
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => withUrl(patchResponse(["{i}"]), "http://app.example/item/3!"),
      () => new Promise<Response>(() => {}),
      () => withUrl(patchResponse(["{h}"]), "http://app.example/!"),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    await click("#item");
    await traverse(-2);
    await click("#home");
    await traverse(-1);
    assert.deepEqual(applied, ["{s}", "{i}", "{h}", "{i}"]);
    assert.equal(requests.length, 4);
    await traverse(-1);
    await tick();
    assert.equal(loc.href, "http://app.example/item/3#reviews");
  });

  it("gives the page shown an entry of its own after a Forward", async () => {
    // The reloaded router knows the current entry. The browser also knows a forward entry.
    entries.push({ url: "http://app.example/docs", state: { k: 9, d: 10 } });
    responses.push(
      () => new Promise<Response>(() => {}),
      () => new Response(null, { status: 204 }),
    );
    scrollBy(100);
    await traverse(1);
    await submit("#post");
    assert.deepEqual(
      entries.map((e) => e.url),
      [
        "http://app.example/cart?x=1",
        "http://app.example/docs",
        "http://app.example/cart?x=1",
      ],
    );
    // Both entries show the same page, each where it was scrolled.
    scrollBy(300);
    await traverse(-2);
    assert.equal(scrollY, 100);
    await traverse(2);
    assert.equal(scrollY, 300);
    assert.equal(requests.length, 2);
  });

  it("still knows its entries after visiting one from before a reload", async () => {
    // The reloaded router knows the current entry. The browser also knows an earlier one.
    entries.unshift({ url: "http://app.example/docs", state: { k: 9, d: 10 } });
    index = 1;
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => withUrl(patchResponse(["{d}"]), "http://app.example/docs!"),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    await traverse(-2);
    await traverse(2);
    assert.deepEqual(applied, ["{s}", "{d}", "{s}"]);
    await traverse(-1);
    await tick();
    assert.ok(calls.includes("go 1"));
    assert.equal(loc.href, "http://app.example/search");
  });

  it("stays put when an entry it cannot place answers 204", async () => {
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => withUrl(patchResponse(["{i}"]), "http://app.example/item/3!"),
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Response(null, { status: 204 }),
    );
    await click("#page");
    await click("#item");
    // An entry from before a reload is not among those this document knows.
    entries[1].state = { k: 2, d: 3 };
    await traverse(-1);
    await traverse(-1);
    await tick();
    assert.ok(!calls.some((call) => call.startsWith("go ")));
  });

  it("leaves a pending traversal alone when a link opens another origin", async () => {
    field("#ext").setAttribute("href", "mailto:a@b.example");
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Promise<Response>(() => {}),
    );
    await click("#page");
    await traverse(-1);
    await click("#ext");
    assert.equal(signals[1]!.aborted, false);
    assert.equal(loc.href, "http://app.example/cart?x=1");
  });

  it("leaves a pending traversal alone when the page handles a click", async () => {
    responses.push(
      () => withUrl(patchResponse(["{s}"]), "http://app.example/search!"),
      () => new Promise<Response>(() => {}),
    );
    await click("#page");
    await traverse(-1);
    field("#item").addEventListener("click", (ev) => ev.preventDefault());
    await click("#item");
    assert.equal(signals[1]!.aborted, false);
    assert.equal(loc.href, "http://app.example/cart?x=1");
  });

  it("abandons a traversal once history returns to the page shown", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    let release!: () => void;
    responses.push(
      () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(withUrl(patchResponse(["{}"]), "http://app.example/cart?x=1"))),
        ),
    );
    await traverse(-1);
    await traverse(1);
    release();
    await tick();
    assert.equal(applied.length, 1);
    assert.equal(loc.href, "http://app.example/search");
  });

  it("reloads a traversed entry that does not answer with a patch", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    responses.push(() =>
      withUrl(
        new Response("<html>", { headers: { "content-type": "text/html" } }),
        "http://app.example/cart?x=1",
      ),
    );
    await traverse(-1);
    assert.equal(calls.at(-1), "reload");
    assert.equal(entries.length, 2);
  });

  it("holds scroll anchoring off for a reload's restore until the page loads", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    scrollBy(700);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    // The reload: the same entry, a new document still streaming in.
    calls = [];
    scrollBy(0);
    maxScroll = 300;
    ({ router } = await import(`../patch.ts?${Math.random()}`));
    router(patch, /^(\/search)$/);
    const { style } = dom.window.document.documentElement;
    assert.equal(style.overflowAnchor, "none");
    maxScroll = 1000;
    // The load ends with the page's first pageshow.
    dom.window.dispatchEvent(
      new dom.window.PageTransitionEvent("pageshow", { persisted: false }),
    );
    assert.deepEqual(calls, ["scrollTo 0,700", "scrollTo 0,700"]);
    assert.equal(scrollY, 700);
    assert.equal(style.overflowAnchor, "");
    // A back/forward cache restore neither scrolls nor focuses a control
    // rendered since the load.
    const { document } = dom.window;
    document.body.insertAdjacentHTML("beforeend", "<input autofocus>");
    restore(true);
    assert.deepEqual(calls, ["scrollTo 0,700", "scrollTo 0,700"]);
    assert.equal(document.activeElement, document.body);
  });

  it("returns a reloaded entry to where it was", async () => {
    responses.push(() =>
      withUrl(patchResponse(["{}"]), "http://app.example/search"),
    );
    await click("#page");
    scrollBy(700);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    // The reload: the same entry, a new document.
    calls = [];
    scrollBy(0);
    ({ router } = await import(`../patch.ts?${Math.random()}`));
    router(patch, /^(\/search)$/);
    assert.deepEqual(calls, ["scrollTo 0,700"]);
  });
});
