import zlib from "node:zlib";

import Table, { HorizontalAlignment } from "cli-table3";
import format from "human-format";
import kleur from "kleur";
import type { Rolldown } from "vite";

import type {
  BuiltRoutes,
  ExternalRoutes,
  HttpVerb,
  RoutableFile,
  Route,
} from "../types";
import { getUniqueSortedVerbs, getVerbs } from "./route";

const HttpVerbColors = {
  get: kleur.green,
  head: kleur.dim().green,
  post: kleur.magenta,
  put: kleur.cyan,
  delete: kleur.red,
  patch: kleur.yellow,
  options: kleur.grey,
  query: kleur.blue,
};

export function logRoutesTable(
  routes: BuiltRoutes,
  externalRoutes: ExternalRoutes[],
  bundle: Rolldown.OutputBundle,
  patchApp?: string,
) {
  const getRouteSize = createRouteSizer(bundle);
  // A patch page first loads the app and the layouts and page it picks.
  const getPageSize = (route: Route) =>
    prettySize(
      (patchApp
        ? getRouteSize(patchApp, [...route.layouts, route.page!])
        : getRouteSize(route.templateFilePath)) || [0, 0],
    );
  const hasMiddleware = routes.list.some((route) => route.middleware.length);
  const hasMeta = routes.list.some((route) => route.meta);

  const headings = ["Method", "Path", "Entry"];
  const colAligns: HorizontalAlignment[] = ["left", "left", "left"];

  if (hasMiddleware) {
    headings.push("MW");
    colAligns.push("right");
  }
  if (hasMeta) {
    headings.push("Meta");
    colAligns.push("center");
  }

  headings.push("Size/GZip");
  colAligns.push("right");

  const table = new Table({
    head: headings.map((title) => kleur.bold(kleur.white(title.toUpperCase()))),
    wordWrap: true,
    colAligns,
    style: { compact: true },
  });

  for (const route of routes.list) {
    const verbs = getVerbs(route, true);
    let firstRow = true;

    for (const verb of verbs) {
      const entryType: string[] = [];
      let size = "";
      const verbCell = verbColor(verb)(verb.toUpperCase());

      if (route.handler) {
        entryType.push(kleur.blue("handler"));
      }
      if (route.page && (verb === "get" || verb === "head")) {
        entryType.push(kleur.yellow("page"));
        if (verb === "get") {
          size = getPageSize(route);
        }
      }

      const row: any[] = [verbCell];

      if (verbs.length === 1 || firstRow) {
        row.push({
          rowSpan: verbs.length,
          content: prettyPath(route.path.path),
        });
        firstRow = false;
      }

      row.push(entryType.join(" -> "));
      hasMiddleware && row.push(route.middleware.length || "");
      hasMeta && row.push(route.meta ? "✓" : "");
      row.push(size || "");

      table.push(row);
    }
  }

  for (const [key, route] of Object.entries(routes.special).sort() as [
    string,
    Route,
  ][]) {
    const row = [kleur.bold(kleur.white("*")), key, kleur.yellow("page")];
    hasMiddleware && row.push("");
    hasMeta && row.push("");

    row.push(getPageSize(route));

    table.push(row);
  }

  for (const external of externalRoutes) {
    for (const route of external.routes) {
      const verbs = getUniqueSortedVerbs(route.verbs);
      let firstRow = true;

      for (const verb of verbs) {
        let size = "";
        const verbCell = verbColor(verb)(verb.toUpperCase());
        const row: any[] = [verbCell];

        if (verbs.length === 1 || firstRow) {
          const routeSize = getRouteSize(route.entryFile);
          if (routeSize) {
            size = prettySize(routeSize);
          }

          row.push({
            rowSpan: verbs.length,
            content: prettyPath(route.path),
          });
          firstRow = false;
        }

        row.push(kleur.magenta(external.name));
        hasMiddleware && row.push("");
        hasMeta && row.push("");
        row.push(size || "");

        table.push(row);
      }
    }
  }

  if (!table.length) {
    table.push([
      {
        colSpan: 4,
        hAlign: "center",
        content: kleur.dim(kleur.white("No routes found")),
      },
    ]);
  }

  console.log(table.toString());
}

/** Sizes a route's entry, and files it loads, with all they import, measuring shared chunks once. */
function createRouteSizer(bundle: Rolldown.OutputBundle) {
  const entries = new Map<string | null, string>();
  const sizes = new Map<string, [number, number]>();
  for (const [fileName, chunk] of Object.entries(bundle)) {
    if (chunk.type === "chunk" && (chunk.isEntry || chunk.isDynamicEntry)) {
      entries.set(chunk.facadeModuleId, fileName);
    }
  }

  return (
    filePath: string | undefined,
    loads: RoutableFile[] = [],
  ): [number, number] | undefined => {
    const entry = entries.get(`${filePath}.html`);
    if (!entry) return;

    let bytes = 0;
    let compBytes = 0;
    const files = new Set([entry]);
    for (const file of loads) {
      const loaded = entries.get(file.filePath);
      if (loaded) files.add(loaded);
    }
    for (const fileName of files) {
      const chunk = bundle[fileName];
      if (chunk?.type !== "chunk") continue;
      for (const id of chunk.imports) files.add(id);
      let size = sizes.get(fileName);
      if (!size) {
        size = [
          Buffer.byteLength(chunk.code),
          zlib.gzipSync(chunk.code, { level: 9 }).length,
        ];
        sizes.set(fileName, size);
      }
      bytes += size[0];
      compBytes += size[1];
    }
    return [bytes, compBytes];
  };
}

// Taken from Next.js
function prettySize([bytes, compBytes]: [number, number]): string {
  if (bytes <= 0) {
    return kleur.gray("0.0 kB");
  }

  const [size, prefix] = format(bytes, { decimals: 1 }).split(/\s+/);
  const compSize = format(compBytes, { decimals: 1, prefix, unit: "B" });

  let str = kleur.white(size) + kleur.gray("/");

  if (compBytes < 20 * 1000) str += kleur.green(compSize);
  else if (compBytes < 50 * 1000) str += kleur.yellow(compSize);
  else str += kleur.bold(kleur.red(compSize));
  return str;
}

function prettyPath(path: string) {
  return path.replace(
    /\/(\$\$?)(`?)([^/`]+)\2/g,
    (_, type, tick, key) =>
      "/" + type + tick + kleur.bold(kleur.dim(key)) + tick,
  );
}

function verbColor(verb: HttpVerb) {
  return verb in HttpVerbColors
    ? HttpVerbColors[verb as keyof typeof HttpVerbColors]
    : kleur.gray;
}
