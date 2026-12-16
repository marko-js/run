import { pagePathname } from "../../runtime/patch-url";
import type { BuiltRoutes } from "../types";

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
