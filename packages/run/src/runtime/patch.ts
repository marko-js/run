/// <reference types="vite/client" />

/**
 * The live page's side of a patch, as marko's `patch($global)` gives it: the
 * request headers to send and the apply for the response, which reads its
 * frames and reports through each callback. A `replay` keeps the page's token.
 * A patch moves an uncontrolled field's default and leaves what the field shows,
 * as a client render does. One started in a submit's dispatch resets the form it
 * submitted after the flush that brings that form's content: the first for a
 * form in the main stream, its `<await>`'s for one in an `<await>` body.
 */
type Patch = (
  signal: AbortSignal,
  replay?: unknown,
) => readonly [
  headers: Record<string, string>,
  apply: (
    response: Response,
    onCommit: () => void,
    onApplied: () => void,
    onEnd: () => void,
    onFail: () => void,
  ) => void,
];
/** A navigation; its one letter names stay short in the router's bundle. */
interface Navigation {
  /** Pop: the entry a traversal arrived at. */
  p?: EntryState;
  /** Scroll: where a traversal's entry was when it was last shown. */
  s?: Scroll;
  /** Hash: the fragment the link, form action or traversed entry named. */
  h?: string;
  /** Form: the submitted one, kept for a possible native resubmission. */
  f?: HTMLFormElement;
  /** By: the link or submit button that started it. */
  b?: HTMLElement | null;
  /** Committed: marko changed the page, so its entry is recorded. */
  c?: 1;
  /** At: where its scroll last left the page, to tell a user's scroll. */
  a?: number;
  /** Done: its scroll landed or gave way to the user's. */
  d?: unknown;
  /** Focused: its `[autofocus]` control took focus, once as a document load's. */
  o?: 1;
  /** Aborting stops the request and the patch, including work still waiting. */
  x?: AbortController | null;
  /** Leaving: after `beforeunload` a failure before the next frame is the
   * browser stopping the page's loads (Firefox does), which leaves it as is. */
  l?: unknown;
}
type Scroll = [x: number, y: number];
/** The router's part of a history entry's state. */
interface EntryState {
  /** Names the entry, so a traversal finds where it was scrolled. */
  k: number;
  /** Names the document it shows, which a fragment entry shares with its page. */
  d: number;
}

/**
 * Where the build's host has each page's patch (`patch-url.ts`), which the build defines: `false` at run's patch URL, or a static
 * host's file at the page's path, which the trailing-slash policy leaves with its slash (`"add"`), without (`"remove"`)
 * or as it is (`true`).
 */
declare const MARKO_RUN_PATCH_FILES: boolean | "add" | "remove";

let patch: Patch | undefined;
let routes: RegExp;
/** The shown page's URL and entry. */
let shown: string;
let entry: EntryState;
/** The entry the browser is at: a traversal's while its page is on the way, else `entry`. */
let at: EntryState;
/**
 * Where each entry was scrolled, kept in the session (as `$MR`) for a reload
 * or a traversal from another document.
 */
let scrolls: Record<number, Scroll> = {};
/** The document's own `overflow-anchor` while a restore holds anchoring off. */
let anchoring: string | null | undefined;
/** The navigation under way: a later one, a traversal or a failure ends it. */
let active: Navigation | undefined;
/**
 * Whether the shown page's response ended, rather than being cut or failing
 * after its commit: a page shown again without it loads again.
 */
let whole: unknown = 1;
/**
 * Whether a failure after its commit left the page incomplete: should an app's
 * prompt keep it through the load, each navigation from it loads a document.
 */
let incomplete: unknown;
/** Back and Forward can replay up to ten complete responses, including form results. */
const kept = new Map<number, Response>();
/** Entries this document knows to be next to each other in the session, in order. */
let order: EntryState[];
/** The browser's own action under way (a resubmission, a fragment), let pass. */
let native: unknown;
/** Where the browser last reported the page scrolled, which a new fragment's
 * entry saves for the entry it left. */
let atX: number;
let atY: number;

/**
 * Turns links and forms to routes into patch requests that update the live
 * document; anything that is not a patch becomes a document load. The app
 * template installs it from its own scope, once. It takes a click or submit
 * only once every page handler has run and none prevented it, and starts its
 * patch in that dispatch so Marko can reset the submitted form when its
 * content arrives. The router aborts any patch it leaves without an answer.
 */
export function router(page: Patch, routePaths: RegExp) {
  if (patch) return;
  patch = page;
  routes = routePaths;
  history.scrollRestoration = "manual";
  atX = scrollX;
  atY = scrollY;
  addEventListener("scroll", (_: Event) => {
    atX = scrollX;
    atY = scrollY;
  });
  // A resubmission is the submit the page already handled: only the browser acts on it.
  addEventListener(
    "submit",
    (ev) => (native ? ev.stopImmediatePropagation() : returnToShown()),
    true,
  );
  // Last in the event's path, so a page's handler at the document still opts out.
  addEventListener("click", onClick);
  addEventListener("submit", onSubmit);
  addEventListener("popstate", onPopState);
  addEventListener("beforeunload", (_: Event) => active && (active.l = 1));
  addEventListener("pagehide", (_: Event) => {
    if (!active?.f) setActive();
    saveScroll();
    try {
      sessionStorage.$MR = JSON.stringify(scrolls);
    } catch {
      // Without storage, a reload starts at the top.
    }
  });
  shown = location.href;
  try {
    scrolls = JSON.parse(sessionStorage.$MR);
  } catch {
    // Nothing kept yet, or no storage.
  }
  const { k = Math.random(), d = Math.random() } = getState();
  const scroll = scrolls[k];
  at = entry = { k, d };
  setEntry(entry);
  order = [entry];
  // A reload or a traversal from another document returns to where it was,
  // again once the page has loaded.
  const restore = scroll && (active = { s: scroll });
  if (restore) scrollEntry(restore);
  addEventListener("pageshow", (ev) => {
    // The back/forward cache restores a page before its response ended (it
    // failed or was cut as the page left): it loads again.
    if (ev.persisted) {
      if (!whole) location.reload();
    } else if (restore) {
      scrollEntry(restore);
      scrollEntry(restore, 1);
    }
  });
}

function onPopState() {
  if (native) return;
  const { k, d } = getState();
  // A fragment during a link or form's navigation belongs to the page shown, even
  // when app code changed the URL. An unkeyed entry elsewhere needs its own read.
  const same =
    (isLocation(shown) && (!d || d === entry.d)) ||
    (!k && active?.x && !active.p);
  const pop = order.find((state) => state.k === k) || {
    k: k || Math.random(),
    d: d || (same ? entry.d : Math.random()),
  };
  if (!k) {
    setEntry(pop);
    record(pop);
  }
  const scroll = scrolls[(at = pop).k];
  if (same) {
    // A traversal within the shown document stops a navigation that has not
    // committed; one that has is this document's, which streams on.
    if (k && !active?.c) {
      setActive();
      holdAnchoring(0);
    }
    // The browser may scroll to a new fragment before its popstate (Firefox
    // does), so the entry it left keeps where the page was last reported.
    if (k) saveScroll();
    else scrolls[entry.k] = [atX, atY];
    entry = pop;
    shown = location.href;
    if (scroll) scrollTo(...scroll);
    // A traversal away cut the shown page's response: it loads in place again.
    if (k && !whole && !active) {
      navigate(location, { p: pop, s: [scrollX, scrollY] });
    }
  } else {
    navigate(location, { p: pop, s: scroll });
  }
}

function onClick(ev: MouseEvent) {
  if (
    ev.defaultPrevented ||
    ev.button ||
    ev.metaKey ||
    ev.ctrlKey ||
    ev.shiftKey ||
    ev.altKey
  ) {
    return;
  }
  const anchor = (ev.target as Element).closest?.<HTMLAnchorElement>("a[href]");
  if (
    !anchor ||
    anchor.isContentEditable ||
    anchor.hasAttribute("download") ||
    isExternal(anchor) ||
    !isSelfTarget(anchor)
  ) {
    return;
  }
  const href = anchor.getAttribute("href")!;
  let url = new URL(href, document.baseURI);
  if (url.origin !== location.origin) return;
  returnToShown();
  url = new URL(href, document.baseURI);
  // A fragment of the current document is the browser's own scroll.
  if (!isRoute(url) || (/#/.test(href) && isLocation(url.href))) {
    return;
  }
  ev.preventDefault();
  navigate(url, { b: anchor });
}

/**
 * A traversal moves the URL before its page arrives. A submit or link meanwhile is the shown
 * page's, as in a browser: it ends the traversal, and that page returns as the next entry.
 */
function returnToShown() {
  if (at !== entry) {
    setActive();
    saveScroll();
    addEntry(entry.d);
  }
}

function onSubmit(ev: SubmitEvent) {
  if (ev.defaultPrevented || incomplete) return;
  const form = ev.target as HTMLFormElement;
  const submitter = ev.submitter;
  const attr = (name: string) =>
    submitter?.getAttribute("form" + name) ?? form.getAttribute(name);
  const method = (attr("method") || "GET").toUpperCase();
  const get = method === "GET";
  // An action resolves against the page's `<base>`; none is the page's own URL.
  const url = new URL(attr("action") || location.href, document.baseURI);
  // Every route the table lists takes a form, as a link: it answers with a patch or a redirect.
  if (
    url.origin !== location.origin ||
    !isRoute(url) ||
    isExternal(form) ||
    !isSelfTarget(form, submitter) ||
    (!get && method !== "POST")
  ) {
    return;
  }
  const data = new FormData(form, submitter);
  // A multipart POST sends the form data itself; anything else, its query.
  const body =
    !get && /^m/i.test(attr("enctype")!)
      ? data
      : new URLSearchParams(data as unknown as string[][]);
  if (get) {
    url.search = body as unknown as string;
  }
  ev.preventDefault();
  navigate(url, { f: form, b: submitter }, get ? undefined : body);
}

// A form's body makes it a mutation (a POST).
async function navigate(url: URL | Location, nav: Navigation, body?: BodyInit) {
  nav.h = url.hash;
  holdAnchoring(0);
  if (incomplete) return load((active = nav), url.href);
  const { signal } = (nav.x = new AbortController());
  // A read of the URL shown replaces its entry, as a browser does.
  const replace = !body && url.href === location.href;
  // Fragment entries share a response, each with its own scroll position.
  const replay = nav.p && kept.get(nav.p.d);
  // Marko's headers name the page's build and what it holds.
  const [headers, apply] = patch!(signal, replay);
  // Start the replacement while Marko can still carry over pending work.
  setActive(nav);
  let response: Response;
  // The copy `apply` reads, which it leaves unread when it is no patch.
  let copy!: Response;
  // A 202 naming a location: run's answer to a redirect, which a GET follows.
  let redirect: string | URL | false | null;
  try {
    // After 20 hops the browser loads the last, as its own redirects stop there.
    for (let hops = 20; ;) {
      // Same-origin, at the patch URL or file `patch-url.ts` names, inline for bytes (an
      // absolute path, which `<base>` doesn't move).
      response =
        replay ||
        (await fetch(
          (MARKO_RUN_PATCH_FILES
            ? patchFilePath(url.pathname)
            : url.pathname + "!") + url.search,
          {
            method: body && "POST",
            body,
            headers,
            signal,
            mode: "same-origin",
          },
        ));
      if (signal.aborted) return;
      // A route of this origin patches as this navigation, which ran any mutation already.
      redirect = response.status === 202 && response.headers.get("location");
      if (!redirect) break;
      redirect = new URL(redirect, response.url);
      if (redirect.origin !== location.origin || !isRoute(redirect) || !--hops)
        break;
      url = redirect;
      // A location naming no fragment keeps the navigation's, as a fetch's redirect does.
      nav.h = redirect.hash || nav.h;
      body = undefined;
    }
  } catch {
    // A mutation may have run before its fetch failed. Only retry reads.
    if (!body) load(nav, url.href);
    else if (nav === active) setActive();
    return;
  }
  // A 204 or 205 keeps the page shown, as a browser does; a traversal has
  // already moved the URL, so it returns to the shown entry where it knows the way.
  if ((response.status | 1) === 205) {
    setActive();
    const from = order.indexOf(at);
    const to = order.indexOf(entry);
    if (at !== entry && ~from && ~to) history.go(to - from);
    return;
  }
  // The page whose patch URL answered (`patch-url.ts`'s, inline), as a redirect within the
  // origin moved it. A server build loads any other URL an answer came from (an edge's redirect).
  const target = new URL(response.url);
  if (MARKO_RUN_PATCH_FILES) {
    target.pathname = filePagePath(target.pathname);
  } else if (target.pathname.endsWith("!")) {
    target.pathname = target.pathname.slice(0, -1);
  }
  target.hash = nav.h;
  const fail = (_?: never) =>
    // Only a POST whose answer Marko left unread can resubmit. A server failure
    // can follow a successful write, so the page stays as for a failed fetch.
    body && !redirect && !nav.l && !copy.bodyUsed
      ? (setActive(), response.status < 500 && resubmit(nav.f!, nav.b))
      : load(
          nav,
          (redirect && /^https?:/i.test(redirect + "") && redirect + "") ||
            // A page a static host has no patch for, as one that redirects, loads
            // from the link's own URL, which may be the only one it is served at.
            (MARKO_RUN_PATCH_FILES ? url : target).href,
        );
  // An in-band redirect is no patch, which `apply` would warn of in a debug build.
  if (redirect) return fail();
  apply(
    // A copy applies, so the response is kept once it ends whole, a mutation's
    // too (as a browser's back/forward cache keeps the page a form landed on).
    (copy = response.clone()),
    // The document changes only once the first frame applies (a held one
    // once its modules land), so a superseded navigation records no entry.
    (_?: never) => {
      // The link or button followed gives up focus, as a load takes it.
      nav.b?.blur();
      whole = 0;
      nav.c = 1;
      shown = target.href;
      saveScroll();
      if (nav.p) {
        entry = nav.p;
        if (shown !== location.href)
          history.replaceState(history.state, "", shown);
      } else addEntry(Math.random(), replace);
    },
    // A frame that applies shows the browser did not stop the response.
    (_?: never) => (nav.l = scrollEntry(nav)),
    (_?: never) => {
      // Nothing is left to stop, and an abort now errors the kept response.
      nav.x = null;
      // The most recently ended documents stay kept, ten at most.
      kept.delete(entry.d);
      if (kept.set(entry.d, response).size > 10)
        kept.delete(kept.keys().next().value!);
      scrollEntry(nav, (whole = 1));
    },
    fail,
  );
}

function setActive(next?: Navigation, controller = active?.x) {
  active = next;
  controller?.abort();
}

/**
 * A traversal or a commit already put the target in the address bar.
 * Assigning a fragment there only scrolls, leaving the old page in place.
 */
function load(nav: Navigation, url: string) {
  if (nav !== active) return;
  // A URL naming no fragment keeps the navigation's, as a redirect does.
  if (!/#/.test(url)) url += nav.h;
  incomplete ||= nav.c;
  setActive();
  if (nav.l) holdAnchoring(0);
  else {
    if (!nav.p && !nav.c) {
      location.assign(url);
      if (!nav.h || location.href !== url) return;
    }
    location.reload();
  }
}

/**
 * Scrolls the arriving entry as content applies, as a document load does: a
 * traversal to where it was, else to its fragment's target, else to the top.
 * It retries as frames apply until it lands, the user scrolls or it `end`s.
 */
function scrollEntry(nav: Navigation, end?: 1) {
  if (nav !== active) return;
  const target = !nav.s && nav.h && hashTarget(nav.h);
  if (end || nav.d || (nav.a !== undefined && nav.a !== scrollY)) {
    // A fragment with no element target (a text fragment) is searched once
    // content ends, as a browser does after a load.
    if (end && nav.h && !nav.s && !nav.d && nav.a === scrollY)
      toFragment(nav.h);
    nav.d = 1;
  } else {
    if (target) toFragment(nav.h!);
    else scrollTo(...(nav.s || [0, 0]));
    nav.a = scrollY;
    nav.d = target || (nav.s ? nav.a + 1 > nav.s[1] : !nav.h);
  }
  // A load focuses its `[autofocus]` control once, unless something holds focus
  // or a fragment names a target, even one yet to arrive; a traversal does not.
  if (
    !nav.p &&
    !nav.o &&
    !target &&
    (!nav.h || end) &&
    document.activeElement === document.body
  ) {
    const control = document.querySelector<HTMLElement>("[autofocus]");
    if (control) {
      nav.o = 1;
      control.focus();
    }
  }
  holdAnchoring(!nav.d);
}

// Scroll anchoring moves the page as content streams in above where it is,
// which a restore would read as the user scrolling: it waits the restore out.
function holdAnchoring(hold: unknown) {
  const { style } = document.documentElement;
  if (hold) {
    anchoring ??= style.overflowAnchor;
    style.overflowAnchor = "none";
  } else if (anchoring != null) {
    style.overflowAnchor = anchoring;
    anchoring = null;
  }
}

// The browser's own fragment navigation, as a document does on finding the
// target: it scrolls, sets `:target` and moves focus; the entry keeps its key.
function toFragment(hash: string) {
  native = 1;
  location.replace(hash);
  native = 0;
  setEntry(entry);
}

function hashTarget(hash: string) {
  let id = hash.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    // A fragment that is not UTF-8 names its target as written.
  }
  return document.getElementById(id) || document.getElementsByName(id)[0];
}

// The shown entry's position, for a later traversal to it.
function saveScroll() {
  scrolls[entry.k] = [scrollX, scrollY];
}

function getState(): Partial<EntryState> {
  const { state } = history;
  return state && typeof state === "object" ? state : {};
}

function setEntry(next: EntryState) {
  history.replaceState(Object.assign(getState(), next), "");
}

// The shown page's entry, after the browser's or in its place.
function addEntry(d: number, replace?: boolean) {
  const next = { k: replace ? entry.k : Math.random(), d };
  record(next, replace);
  history[replace ? "replaceState" : "pushState"](
    (at = entry = next),
    "",
    shown,
  );
}

// A replace changes only the browser's entry. A push discards the forward ones.
function record(next: EntryState, replace?: boolean) {
  // An entry from before a reload may be any distance from those known: the list restarts there.
  if (!order.includes(at)) order = [at];
  const index = order.indexOf(at) + +!replace;
  for (const { k, d } of order.splice(index, replace ? 1 : Infinity, next)) {
    delete scrolls[k];
    // A fragment may still show the document of an entry that is gone.
    if (!order.some((state) => state.d === d)) kept.delete(d);
  }
}

// The browser's own submission, past this router once.
function resubmit(form: HTMLFormElement, submitter?: HTMLElement | null) {
  native = 1;
  try {
    form.requestSubmit(submitter);
  } catch {
    // The page removed its submitter meanwhile: the form submits without it.
    form.requestSubmit();
  } finally {
    native = 0;
  }
}

// Routes match as the server does, on the decoded path.
function isRoute(url: { pathname: string }) {
  try {
    return routes.test(decodeURIComponent(url.pathname));
  } catch {
    // A malformed percent-escape matches no route.
  }
}

// `patch-url.ts`'s `patchFilePath`, of the path the build's trailing-slash policy leaves.
function patchFilePath(pathname: string) {
  const path =
    MARKO_RUN_PATCH_FILES === true ? pathname : canonicalPath(pathname);
  return path.endsWith("/") ? path + "index.js" : path + ".js";
}

// `patch-url.ts`'s `filePagePath`.
function filePagePath(pathname: string) {
  return pathname.endsWith("/index.js")
    ? pathname.slice(0, -8)
    : pathname.endsWith(".js")
      ? pathname.slice(0, -3)
      : pathname;
}

// The path the build's trailing-slash policy leaves, which the crawler names the page's file by:
// the app's root (Vite's base, or `/` where that is no path) keeps its slash.
function canonicalPath(pathname: string) {
  return MARKO_RUN_PATCH_FILES === "add"
    ? pathname.endsWith("/")
      ? pathname
      : pathname + "/"
    : pathname !== "/" &&
        pathname !== import.meta.env.BASE_URL &&
        pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
}

// Whether a URL names the document in the address bar, whatever its fragment.
function isLocation(href: string) {
  return href.split("#")[0] === location.href.split("#")[0];
}

function isExternal(el: Element) {
  return /(^|\s)external(\s|$)/i.test(el.getAttribute("rel") || "");
}

function isSelfTarget(el: Element, submitter?: HTMLElement | null) {
  const target =
    submitter?.getAttribute("formtarget") ?? el.getAttribute("target");
  return !target || target === "_self";
}
