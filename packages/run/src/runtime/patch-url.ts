// Where a page's patch is, which run owns: at its URL on run's server, or in its file on a
// static host. The client router writes the same forms inline (`patch.ts`), with the build's policy.

/** The path of the patch of the page at `pathname` on run's server: its path with a final `!`, before the query. */
export function patchPathname(pathname: string) {
  return pathname + "!";
}

/** The page whose patch is at `pathname` on run's server, or `pathname` itself where it names none. */
export function pagePathname(pathname: string) {
  return pathname.endsWith("!") ? pathname.slice(0, -1) : pathname;
}

/** The static host's file of the patch of the page at `pathname`: its path with `.js`, or `index.js` after a final `/`. */
export function patchFilePath(pathname: string) {
  return pathname.endsWith("/") ? pathname + "index.js" : pathname + ".js";
}

/** The page whose patch is the static host's file at `pathname`, or `pathname` itself where it names none. */
export function filePagePath(pathname: string) {
  return pathname.endsWith("/index.js")
    ? pathname.slice(0, -8)
    : pathname.endsWith(".js")
      ? pathname.slice(0, -3)
      : pathname;
}
