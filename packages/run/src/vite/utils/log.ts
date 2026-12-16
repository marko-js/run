import zlib from "node:zlib";

import Table, { HorizontalAlignment } from "cli-table3";
import format from "human-format";
import kleur from "kleur";
import type { Rolldown } from "vite";

import type { BuiltRoutes, ExternalRoutes, HttpVerb, Route } from "../types";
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
          const routeSize = (patchApp
            ? computePatchRouteSize(patchApp, route, bundle)
            : computeRouteSize(route.templateFilePath, bundle)) || [0, 0];
          size = prettySize(routeSize);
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

    const routeSize = (patchApp
      ? computePatchRouteSize(patchApp, route, bundle)
      : computeRouteSize(route.templateFilePath, bundle)) || [0, 0];
    row.push(prettySize(routeSize));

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
          const routeSize = computeRouteSize(route.entryFile, bundle);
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

function computeRouteSize(
  filePath: string | undefined,
  bundle: Rolldown.OutputBundle,
): [number, number] | undefined {
  const chunk = filePath && findEntryChunk(filePath, bundle);
  if (chunk) return computeChunkSize(chunk, bundle);
}

// A patch page's first load: the app entry plus the lazy chunks of its
// layouts and page (a layout every page shares is already in the entry).
function computePatchRouteSize(
  appFilePath: string,
  route: Route,
  bundle: Rolldown.OutputBundle,
): [number, number] | undefined {
  const entry = findEntryChunk(appFilePath, bundle);
  if (!entry) return;
  const seen = new Set([entry.fileName]);
  const size = computeChunkSize(entry, bundle, seen);
  for (const file of [...route.layouts, route.page!]) {
    for (const chunk of Object.values(bundle)) {
      if (
        chunk.type === "chunk" &&
        !seen.has(chunk.fileName) &&
        chunk.moduleIds.some(
          (id) => id === file.filePath || id.startsWith(`${file.filePath}?`),
        )
      ) {
        seen.add(chunk.fileName);
        const [bytes, compBytes] = computeChunkSize(chunk, bundle, seen);
        size[0] += bytes;
        size[1] += compBytes;
      }
    }
  }
  return size;
}

function findEntryChunk(filePath: string, bundle: Rolldown.OutputBundle) {
  for (const chunk of Object.values(bundle)) {
    if (
      chunk.type === "chunk" &&
      chunk.isEntry &&
      chunk.facadeModuleId === `${filePath}.html`
    ) {
      return chunk;
    }
  }
}

function gzipSize(source: string | Uint8Array): number {
  return zlib.gzipSync(source, { level: 9 }).length;
}

function byteSize(source: string | Uint8Array): number {
  return new Blob([source as BlobPart]).size;
}

function computeChunkSize(
  chunk: Rolldown.OutputChunk | Rolldown.OutputAsset,
  bundle: Rolldown.OutputBundle,
  seen: Set<string> = new Set(),
): [number, number] {
  if (chunk.type === "asset") {
    return [byteSize(chunk.source), gzipSize(chunk.source)];
  }

  const size: [number, number] = [byteSize(chunk.code), gzipSize(chunk.code)];
  for (const id of chunk.imports) {
    if (!seen.has(id) && Object.hasOwn(bundle, id)) {
      const [bytes, compBytes] = computeChunkSize(bundle[id], bundle, seen);
      size[0] += bytes;
      size[1] += compBytes;
      seen.add(id);
    }
  }
  return size;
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
