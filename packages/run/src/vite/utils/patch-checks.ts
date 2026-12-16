import {
  filePagePath,
  pagePathname,
  patchFilePath,
} from "../../runtime/patch-url";
import type { BuiltRoutes } from "../types";
import { hasVerb } from "./route";

/**
 * Rules out a route or public file at a patch build's patch URLs (`runtime/patch-url.ts`): each of
 * `publicFiles` is a file or directory in the public directory, from `/`.
 */
export function assertPatchPaths(routes: BuiltRoutes, publicFiles: string[]) {
  for (const route of routes.list) {
    if (
      route.path.segments.some((segment) => pagePathname(segment) !== segment)
    ) {
      throw new Error(
        `Route ${route.path.path} has a segment ending in \`!\`, which a patch build's patch URLs end in. Rename it, or turn off \`patches\`.`,
      );
    }
  }
  for (const file of publicFiles) {
    // Hosts serve an `.html` or `.htm` file at its path without the extension.
    const path = file.replace(/\.html?$/, "");
    if (pagePathname(path) !== path) {
      throw new Error(
        `Public file ${file} is served at a path ending in \`!\`, which a patch build's patch URLs end in. Rename it, or turn off \`patches\`.`,
      );
    }
  }
}

/**
 * Rules out what would stand in for a static patch build's patch files (`runtime/patch-url.ts`):
 * a route or public file at one, and a route whose file is another page's (one ending in `index`).
 */
export function assertPatchFilePaths(
  routes: BuiltRoutes,
  publicFiles: string[],
) {
  // A link's or a form's: a handler with no page is assumed to redirect to one.
  const patched = routes.list.filter(
    (route) => hasVerb(route, "get") || hasVerb(route, "post"),
  );
  for (const route of patched) {
    const file = patchFilePath(route.path.path);
    if (filePagePath(file) !== route.path.path) {
      throw new Error(
        `Route ${route.path.path} cannot be patched from a static host: its patch file, ${file}, is that of ${filePagePath(file)}. Rename it, or turn off \`patches\`.`,
      );
    }
  }
  const assertNoPatchFile = (name: string, path: string) => {
    const page = filePagePath(path);
    const route =
      page !== path &&
      patched.find((route) =>
        overlaps(route.path.segments, page.split("/").filter(Boolean)),
      );
    if (route) {
      throw new Error(
        `${name} is at the patch file of route ${route.path.path}, which a static patch build writes at its path with \`.js\`. Rename it, or turn off \`patches\`.`,
      );
    }
  };
  for (const route of routes.list) {
    assertNoPatchFile(
      `Route ${route.path.path}`,
      "/" + route.path.segments.join("/"),
    );
  }
  for (const file of publicFiles) {
    assertNoPatchFile(`Public file ${file}`, file);
  }
}

// Whether a route's segments (`$` is one segment, `$$` the rest) match a path's,
// which may hold `$` but no `$$`, since no segment follows a catch-all.
function overlaps(a: string[], b: string[], i = 0): boolean {
  return (
    a[i] === "$$" ||
    (i < a.length && i < b.length
      ? (a[i] === "$" || b[i] === "$" || a[i] === b[i]) && overlaps(a, b, i + 1)
      : a.length === b.length)
  );
}
