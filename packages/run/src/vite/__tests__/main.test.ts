import fs from "fs";
import snap from "mocha-snap";
import path from "path";
import url from "url";

import { prepareError } from "../../adapter/utils";
import {
  patchPages,
  renderMiddleware,
  renderPatchApp,
  renderRouteEntry,
  renderRouter,
  renderRouteTemplate,
  renderRouteTypeInfo,
} from "../codegen";
import { httpVerbs, patchAppFilename } from "../constants";
import { buildRoutes, type RouteSource } from "../routes/builder";
import { createTestWalker } from "../routes/walk";
import type { RoutableFile } from "../types";
import type { BuiltRoutes, HttpVerb, Route } from "../types";
import { readUrlPaths } from "../utils/fs";
import { assertPatchFilePaths, assertPatchPaths } from "../utils/patch-checks";
import { createDirectory } from "./utils/fakeFS";
import { normalizeErrorStack } from "./utils/sanitize";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const FIXTURES = path.join(__dirname, "fixtures");

describe("router codegen", () => {
  for (const fixture of fs.readdirSync(FIXTURES)) {
    if (fixture.endsWith(".skip")) {
      it.skip(fixture.slice(0, -".skip".length));
      continue;
    }

    it(fixture, async () => {
      const dir = path.join(FIXTURES, fixture);
      const routesDir = path.join(dir, "src", "routes");
      const typesDir = path.join(dir, ".marko-run");
      const entryFilesDir = path.join(dir, "dist", ".marko-run");
      const sources: RouteSource[] = [];
      const jsonData = new Map<string, Record<string, unknown>>();

      function getFileData<T extends Record<string, unknown>>(
        file: RoutableFile,
      ) {
        return jsonData.get(file.filePath) as T;
      }

      for (const file of await fs.promises.readdir(dir, {
        recursive: false,
        withFileTypes: true,
      })) {
        if (file.isFile()) {
          const match = /^routes(?:-(.+))?\.txt$/.exec(file.name);
          if (match) {
            const filename = path.join(dir, file.name);
            const src = await fs.promises.readFile(filename, "utf-8");
            sources.push({
              walker: createTestWalker(
                createDirectory(src, routesDir, (filePath, data) =>
                  jsonData.set(filePath, JSON.parse(data)),
                ),
              ),
              basePath: match[1],
            });
          }
        }
      }

      if (!sources.length) {
        throw new Error("Missing routes.txt");
      }

      let routes: BuiltRoutes | undefined;
      let error: Error | undefined;

      try {
        routes = await buildRoutes(sources, entryFilesDir);
        // Handler verbs, as the plugin reads them from the handler's exports.
        for (const route of routes.list) {
          if (route.handler) {
            const handlerData = getFileData<{ verbs: HttpVerb[] }>(
              route.handler,
            );
            const verbs = handlerData?.verbs.filter((v) =>
              httpVerbs.includes(v),
            );
            route.handler.verbs = verbs?.length ? verbs : (httpVerbs as any);
          }
        }
        // A `patch-*` fixture's public files are those under its `public`; a
        // `patch-static-*` one is a static build's, whose patches are files.
        if (fixture.startsWith("patch-")) {
          (fixture.startsWith("patch-static-")
            ? assertPatchFilePaths
            : assertPatchPaths)(routes, readUrlPaths(path.join(dir, "public")));
        }
      } catch (err) {
        error = err as Error;
      }

      let routesSnap = "# Routes\n\n";
      let routerSnap: string;
      let typesSnap = "";

      if (error || !routes) {
        normalizeErrorStack((error ||= new Error("No routes generated")));
        const preparedError = prepareError(error);
        routerSnap = `throw ${JSON.stringify({
          message: preparedError.message
            .replaceAll(process.cwd(), "")
            .replace(/\\/g, "/"),
          stack: preparedError.stack,
        })}`;
      } else {
        // A `patch-*` fixture renders as a patch build.
        const patches = fixture.startsWith("patch-")
          ? {
              filePath: path.join(entryFilesDir, patchAppFilename),
              pages: patchPages(routes),
              base: "/",
              files: fixture.startsWith("patch-static-"),
            }
          : undefined;
        if (patches) {
          routesSnap += "## App\n";
          routesSnap += "```marko\n";
          routesSnap += renderPatchApp(routes, patches);
          routesSnap += "```\n---\n\n";
        }
        if (routes.middleware.length) {
          routesSnap += `## Middleware\n`;
          routesSnap += "```js\n";
          routesSnap += renderMiddleware(routes.middleware, dir);
          routesSnap += "```\n---\n\n";
        }

        let i = 0;
        for (const route of routes.list) {
          if (i > 0) {
            routesSnap += "---\n";
          }
          routesSnap += `## Route \`\`${route.key}\`\`\n`;
          routesSnap += `### Path: \`\`${route.path.path}\`\`\n`;

          if (route.page && !patches) {
            const layoutData = route.layouts.length
              ? getFileData<{ api: string }>(route.layouts[0])
              : undefined;
            routesSnap += "### Template\n";
            routesSnap += "```marko\n";
            routesSnap += renderRouteTemplate(route, layoutData?.api);
            routesSnap += "```\n";
          }
          routesSnap += "### Handler\n";
          routesSnap += "```js\n";
          routesSnap += renderRouteEntry(route, dir, patches);
          routesSnap += "```\n";
          i++;
        }

        for (const route of Object.values(routes.special) as Route[]) {
          if (route.page && route.layouts.length && !patches) {
            routesSnap += `\n\n## Special \`${route.key}\`\n`;
            routesSnap += "### Template\n";
            routesSnap += "```marko\n";
            routesSnap += renderRouteTemplate(route);
            routesSnap += "```\n";
          }
        }

        routerSnap = renderRouter(routes, dir, undefined, undefined, patches);
        typesSnap = await renderRouteTypeInfo(routes, typesDir);
      }

      await Promise.all(
        [
          routerSnap && snap(routerSnap, { ext: ".router.js", dir }),
          routesSnap && snap(routesSnap, { ext: ".routes.md", dir }),
          typesSnap && snap(typesSnap, { ext: ".routetypes.d.ts", dir }),
        ].filter(Boolean),
      );
    });
  }
});
