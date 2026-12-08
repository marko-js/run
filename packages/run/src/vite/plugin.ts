import markoVitePlugin from "@marko/vite";
import browserslist from "browserslist";
import createDebug from "debug";
import { resolveToEsbuildTarget } from "esbuild-plugin-browserslist";
import fs from "fs";
import { glob } from "glob";
import path from "path";
import { fileURLToPath } from "url";
import {
  BuildEnvironment,
  buildErrorMessage,
  type Environment,
  mergeConfig,
  type ModuleNode,
  type Plugin,
  type ResolvedConfig,
  type Rolldown,
  transformWithOxc,
  type ViteDevServer,
} from "vite";

import { prepareError } from "../adapter/utils";
import {
  filePagePath,
  patchFilePath,
  patchPathname,
} from "../runtime/patch-url";
import {
  type PatchApp,
  patchPages,
  renderMiddleware,
  renderPatchApp,
  renderRouteEntry,
  renderRouter,
  renderRouteTemplate,
  renderRouteTypeInfo,
} from "./codegen";
import {
  httpVerbs,
  markoRunFilePrefix,
  patchAppFilename,
  RoutableFileTypes,
  virtualFilePrefix,
} from "./constants";
import { buildRoutes, matchRoutableFile } from "./routes/builder";
import { createFSWalker } from "./routes/walk";
import type {
  Adapter,
  BuiltRoutes,
  ExternalRoutes,
  HttpVerb,
  Options,
  PackageData,
  Route,
} from "./types";
import appendAgentFixGuide from "./utils/agent-fix-guide";
import { getExportIdentifiers } from "./utils/ast";
import {
  getExternalAdapterOptions,
  getExternalPluginOptions,
  setExternalPluginOptions,
} from "./utils/config";
import { normalizePath, readUrlPaths } from "./utils/fs";
import {
  findHrefReplacements,
  type HrefReplacements,
} from "./utils/href-replace";
import { logRoutesTable } from "./utils/log";
import { assertPatchFilePaths, assertPatchPaths } from "./utils/patch-checks";
import { ReadOncePersistedStore } from "./utils/read-once-persisted-store";
import { getRouteVirtualFileName } from "./utils/route";
import { loadViteRolldown } from "./utils/vite-rolldown";

const debug = createDebug("@marko/run");

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PLUGIN_NAME_PREFIX = "marko-run-vite";
const CLIENT_OUT_DIR = "public";
const MIDDLEWARE_FILENAME = `${markoRunFilePrefix}middleware.js`;
const ROUTER_FILENAME = `${markoRunFilePrefix}router.js`;

export const defaultPort = Number(process.env.PORT || 3000);

interface TimeMetrics {
  routesBuild: number;
  routesRender: number;
}

interface RouteData {
  routes: BuiltRoutes;
  files: { key: string; code: string }[];
  times: TimeMetrics;
  builtEntries: string[];
  sourceEntries: string[];
}

declare module "vite" {
  interface TransformResult {
    exports?: string[];
  }
}

export default function markoRun(opts: Options = {}): Plugin[] {
  let routesDir: NonNullable<(typeof opts)["routesDir"]>;
  let adapter: NonNullable<(typeof opts)["adapter"]> | null;
  let trailingSlashes: NonNullable<(typeof opts)["trailingSlashes"]>;
  const { ...markoVitePluginOptions } = opts;
  const patches = !!opts.patches;
  let patchApp: PatchApp | undefined;
  // Whether the adapter's host has each page's patch as a file (a static build).
  let patchFiles = false;

  let store: ReadOncePersistedStore<RouteData>;
  let root: string;
  let shouldEmptyOutDir = false;
  let outputDir: string;
  let resolvedRoutesDir: string;
  let entryFilesDir: string;
  let entryFilesDirPosix: string;
  let relativeEntryFilesDirPosix: string;
  let typesDir: string;
  let isBuild = false;
  let isSSRBuild = false;
  let tsConfigExists: boolean | undefined;
  let ssrEntryFiles: string[];
  let devEntryFile: string;
  let devEntryFilePosix: string;
  let routerFacadeId: string | undefined;
  let devServer: ViteDevServer;
  let routes: BuiltRoutes;
  let entryTemplates: Set<string>;
  let entryTemplateImporters: Set<string>;
  let routeData!: RouteData;
  let resolvedConfig: ResolvedConfig;
  let typesFile: string | undefined;
  let runtimeInclude: string | undefined;
  let nativeMagicString = false;

  const externalRoutes = new Set<ExternalRoutes>();
  const seenErrors = new Set<string>();
  const virtualFiles = new Map<string, string>();
  const writtenEntryTemplates = new Map<string, string>();

  let times: TimeMetrics = {
    routesBuild: 0,
    routesRender: 0,
  };

  async function loadModule(context: Rolldown.PluginContext, id: string) {
    if ("transformRequest" in context.environment) {
      await context.environment.transformRequest(id);
      return context.getModuleInfo(id);
    }
    return await context.load({ id });
  }

  async function getExportsFromFile(
    context: Rolldown.PluginContext,
    filePath: string,
  ) {
    if (devServer) {
      if (/\.[cm]?[jt]sx?$/i.test(filePath)) {
        // Parsed in isolation: these are server-only files, and transforming
        // them through a dev environment pulls in their whole import graph.
        const source = await fs.promises.readFile(filePath, "utf-8");
        const { code } = await transformWithOxc(source, filePath);
        return getExportIdentifiers(context.parse(code));
      }
      // Anything else (e.g. `.marko`) must compile before it parses as JS.
      const result = await devServer.transformRequest(filePath, { ssr: false });
      return result ? getExportIdentifiers(context.parse(result.code)) : [];
    }
    const result = await context.load({
      id: filePath,
      resolveDependencies: false,
    });
    return result.exports || [];
  }

  let routeMarkoApiCache: Map<Route, string | undefined> | undefined;
  async function getMarkoApiForRoute(
    context: Rolldown.PluginContext,
    route: Route,
  ) {
    routeMarkoApiCache ??= new Map();
    if (!routeMarkoApiCache.has(route)) {
      const markoAPI = route.layouts.length
        ? ((await loadModule(context, normalizePath(route.layouts[0].filePath)))
            ?.meta?.markoAPI as string | undefined)
        : undefined;
      routeMarkoApiCache.set(route, markoAPI);
      return markoAPI;
    }
    return routeMarkoApiCache.get(route);
  }

  async function writeTypesFile(routes: BuiltRoutes) {
    if (
      routes &&
      (tsConfigExists ??= await globFileExists(
        root,
        "{.tsconfig*,tsconfig*.json}",
      ))
    ) {
      const filepath = path.join(typesDir, "routes.d.ts");

      const data = await renderRouteTypeInfo(routes, typesDir, adapter);

      if (data !== typesFile || !fs.existsSync(filepath)) {
        await ensureDir(typesDir);
        await fs.promises.writeFile(filepath, (typesFile = data));
      }
    }
  }

  // Nonzero while a build is in flight; each invalidation bumps it so the
  // build's loop re-walks, and every awaiter settles on current routes.
  let buildVirtualFilesVersion = 0;
  let buildVirtualFilesResult: Promise<BuiltRoutes> | undefined;

  function invalidateVirtualFiles() {
    if (buildVirtualFilesVersion > 0) {
      buildVirtualFilesVersion++;
    } else {
      buildVirtualFilesResult = undefined;
    }
    renderVirtualFilesResult = undefined;
    routeMarkoApiCache = undefined;
  }

  function buildVirtualFiles() {
    return (buildVirtualFilesResult ??= (async () => {
      buildVirtualFilesVersion = 1;
      try {
        let built: BuiltRoutes | undefined;
        if (fs.existsSync(resolvedRoutesDir)) {
          // A superseded walk reruns, so it must not touch shared state.
          let version: number;
          do {
            version = buildVirtualFilesVersion;
            built = await buildRoutes(
              {
                walker: createFSWalker(resolvedRoutesDir),
              },
              entryFilesDir,
            );
          } while (version !== buildVirtualFilesVersion);
        }

        if (built) {
          if (
            !isBuild &&
            !built.list.length &&
            !Object.keys(built.special).length
          ) {
            console.warn(`No routes found in ${resolvedRoutesDir}`);
          }
        } else {
          built = {
            list: [],
            special: {},
            middleware: [],
          };

          if (!isBuild) {
            console.warn(
              `Routes directory ${resolvedRoutesDir} does not exist`,
            );
          }
        }

        routes = built;
        virtualFiles.clear();
        entryTemplates = new Set();
        entryTemplateImporters = new Set();
        if (patches) {
          patchApp = {
            filePath: path.join(entryFilesDir, patchAppFilename),
            pages: patchPages(routes),
            // A URL base names where assets are, not pages.
            base: resolvedConfig.base.startsWith("/")
              ? resolvedConfig.base
              : "/",
            files: patchFiles,
          };
          entryTemplates.add(normalizePath(patchApp.filePath));
        }

        for (const route of routes.list) {
          if (route.templateFilePath && !patches) {
            entryTemplates.add(normalizePath(route.templateFilePath));
          }
          for (const middleware of route.middleware) {
            entryTemplateImporters.add(normalizePath(middleware.filePath));
          }
          if (route.handler) {
            entryTemplateImporters.add(normalizePath(route.handler.filePath));
          }

          virtualFiles.set(
            path.posix.join(root, getRouteVirtualFileName(route)),
            "",
          );
        }
        for (const route of Object.values(routes.special) as Route[]) {
          if (route.templateFilePath && !patches) {
            entryTemplates.add(normalizePath(route.templateFilePath));
          }
        }

        if (routes.middleware.length) {
          virtualFiles.set(path.posix.join(root, MIDDLEWARE_FILENAME), "");
        }
        virtualFiles.set(path.posix.join(root, ROUTER_FILENAME), "");

        for (const externalRoute of externalRoutes) {
          for (const { entryFile } of externalRoute.routes) {
            if (/\.marko(\?.*)?$/i.test(entryFile)) {
              entryTemplates.add(normalizePath(entryFile));
            } else {
              entryTemplateImporters.add(normalizePath(entryFile));
            }
          }
        }

        return routes;
      } finally {
        buildVirtualFilesVersion = 0;
      }
    })().catch((err) => {
      // Point coding agents at the cheat sheet on route-build errors,
      // whichever plugin hook triggered the build.
      throw appendAgentFixGuide(err);
    }));
  }

  async function writeEntryTemplate(
    context: Rolldown.PluginContext,
    route: Route,
  ) {
    const filePath = route.templateFilePath!;
    const source = renderRouteTemplate(
      route,
      await getMarkoApiForRoute(context, route),
    );
    writeTemplate(filePath, source);
  }

  function writeTemplate(filePath: string, source: string) {
    const previous = writtenEntryTemplates.get(filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
    writtenEntryTemplates.set(filePath, source);
    if (devServer && previous !== undefined && previous !== source) {
      // Drops what Vite and @marko/vite cached for the template. Rewriting the
      // directory does not reliably produce the events they listen for.
      devServer.watcher.emit("all", "change", filePath);
      devServer.watcher.emit("change", filePath);
    }
  }

  let renderVirtualFilesResult: Promise<void> | undefined;
  function renderVirtualFiles(context: Rolldown.PluginContext) {
    return (renderVirtualFilesResult ??= (async () => {
      try {
        const routes = await buildVirtualFiles();
        if (fs.existsSync(entryFilesDir)) {
          fs.rmSync(entryFilesDir, { recursive: true });
        }

        for (const route of routes.list) {
          if (route.handler) {
            const exports = await getExportsFromFile(
              context,
              route.handler.filePath,
            );
            route.handler.verbs = [];
            for (const name of exports) {
              const verb = name.toLowerCase() as HttpVerb;
              if (name === verb.toUpperCase() && httpVerbs.includes(verb)) {
                route.handler.verbs.push(verb);
              }
            }
            if (!route.handler.verbs.length) {
              const nearMisses = exports.filter(
                (name) =>
                  name !== name.toUpperCase() &&
                  httpVerbs.includes(name.toLowerCase() as HttpVerb),
              );
              context.warn(
                `Did not find any http verb exports in ${path.relative(root, route.handler.filePath)} - expected ${httpVerbs.map((v) => v.toUpperCase()).join(", ")}${
                  nearMisses.length
                    ? `. Found \`${nearMisses.join("`, `")}\` - verb exports must be uppercase, e.g. \`export const ${nearMisses[0].toUpperCase()} = Run.${nearMisses[0].toUpperCase()}(handler)\``
                    : ""
                }`,
              );
            }
          }

          if (route.templateFilePath && !patchApp) {
            await writeEntryTemplate(context, route);
          }

          virtualFiles.set(
            path.posix.join(root, getRouteVirtualFileName(route)),
            renderRouteEntry(route, root, patchApp),
          );
        }
        for (const route of Object.values(routes.special) as Route[]) {
          if (!patchApp) await writeEntryTemplate(context, route);
        }
        if (patchApp) {
          // The app template is a tags template; a class-API layout cannot
          // compose into it and marko's error would not name the cause.
          for (const route of routes.list) {
            if (
              route.page &&
              (await getMarkoApiForRoute(context, route)) === "class"
            ) {
              throw new Error(
                `Route ${route.key} has a class API layout (${path.relative(root, route.layouts[0].filePath)}); patches pages need tags API layouts.`,
              );
            }
          }
          (patchFiles ? assertPatchFilePaths : assertPatchPaths)(
            routes,
            readUrlPaths(resolvedConfig.publicDir),
          );
          writeTemplate(patchApp.filePath, renderPatchApp(routes, patchApp));
        }
        if (routes.middleware.length) {
          for (const middleware of routes.middleware) {
            if (
              !(
                await getExportsFromFile(context, middleware.filePath)
              ).includes("default")
            ) {
              context.warn(
                `Did not find a default export in middleware '${path.relative(root, middleware.filePath)}'`,
              );
            }
          }

          virtualFiles.set(
            path.posix.join(root, MIDDLEWARE_FILENAME),
            renderMiddleware(routes.middleware, root),
          );
        }

        runtimeInclude = await adapter?.runtimeInclude?.();

        virtualFiles.set(
          path.posix.join(root, ROUTER_FILENAME),
          renderRouter(
            routes,
            root,
            runtimeInclude,
            { trailingSlashes },
            patchApp,
          ),
        );

        await writeTypesFile(routes);
        if (adapter?.routesGenerated) {
          await adapter.routesGenerated({
            routes,
            virtualFiles: new Map(virtualFiles.entries()),
            meta: {
              buildTime: times.routesBuild,
              renderTime: times.routesRender,
            },
          });
          if (!isBuild) {
            await opts?.emitRoutes?.(routes.list);
          }
        }
      } catch (err) {
        // Tag codegen errors too (route-build errors arrive already tagged);
        // `prepareError` reads `message`, so the dev overlay carries it as well.
        appendAgentFixGuide(err);
        if (isBuild) {
          throw err;
        }
        virtualFiles.set(
          path.posix.join(root, ROUTER_FILENAME),
          `throw ${JSON.stringify(prepareError(err as Error))}`,
        );
      }
    })());
  }

  /**
   * Whether this client build has `experimental.nativeMagicString` on, so
   * `Run.href` replacements can return Rolldown's magic string. That needs the
   * build to run on the Vite and Rolldown that `@marko/run` loads.
   */
  async function isNativeMagicStringEnabled(
    context: Rolldown.PluginContext & { environment: Environment },
  ) {
    const { environment } = context;
    return (
      !!environment.config.build.rolldownOptions.experimental
        ?.nativeMagicString &&
      environment instanceof BuildEnvironment &&
      context.meta.rolldownVersion === (await loadViteRolldown()).VERSION
    );
  }

  return [
    defaultConfigPlugin,
    {
      name: `${PLUGIN_NAME_PREFIX}:pre`,
      enforce: "pre",
      api: {
        addExternalRoutes(routes: ExternalRoutes) {
          externalRoutes.add(routes);
          return () => {
            externalRoutes.delete(routes);
          };
        },
      },
      async config(config, env) {
        const externalPluginOptions = getExternalPluginOptions(config);
        if (externalPluginOptions) {
          opts = mergeConfig(opts, externalPluginOptions);
        }

        root = normalizePath(config.root || process.cwd());
        isBuild = env.command === "build";
        isSSRBuild = isBuild && Boolean(config.build?.ssr);
        adapter = await resolveAdapter(
          root,
          opts,
          (config.logLevel !== "silent" && !isBuild) || isSSRBuild,
        );

        if (adapter) {
          adapter.configure?.({
            ...getExternalAdapterOptions(config),
            root,
            isBuild,
          });
          const adapterOptions = await adapter.pluginOptions?.(opts);
          if (adapterOptions) {
            opts = mergeConfig(opts, adapterOptions);
          }
        }

        routesDir = opts.routesDir || "src/routes";
        trailingSlashes = opts.trailingSlashes || "RedirectWithout";
        store = new ReadOncePersistedStore(
          `vite-marko-run${opts.runtimeId ? `-${opts.runtimeId}` : ""}`,
        );
        markoVitePluginOptions.runtimeId = opts.runtimeId;
        markoVitePluginOptions.basePathVar = opts.basePathVar;
        markoVitePluginOptions.isEntry = (importee, importer) => {
          return (
            entryTemplates.has(importee) ||
            entryTemplateImporters.has(importer) ||
            adapter?.isEntryTemplate?.({ template: importee, importer }) ||
            false
          );
        };

        resolvedRoutesDir = path.resolve(root, routesDir);
        outputDir = path.join(root, config.build?.outDir || "dist");
        // Dev entries intentionally live in the build outDir: a build deletes
        // them out from under a running dev server, and that is accepted.
        entryFilesDir = path.join(outputDir, ".marko-run");
        entryFilesDirPosix = normalizePath(entryFilesDir);
        relativeEntryFilesDirPosix = normalizePath(
          path.relative(root, entryFilesDir),
        );

        typesDir = path.join(root, ".marko-run");
        devEntryFile = path.join(root, "index.html");
        devEntryFilePosix = normalizePath(devEntryFile);
        let outDir = config.build?.outDir || "dist";
        const assetsDir = config.build?.assetsDir || "assets";
        let rolldownOutputOptions = config.build?.rolldownOptions?.output;

        if (isBuild) {
          if (!isSSRBuild) {
            outDir = path.join(outDir, CLIENT_OUT_DIR);
          }

          rolldownOutputOptions = mergeOutputOptions(
            {
              assetFileNames(info) {
                const name = info.names?.[0] && cleanFileName(info.names[0]);
                return name
                  ? `${assetsDir}/${name}-[hash].[ext]`
                  : `${assetsDir}/_[hash].[ext]`;
              },
              entryFileNames(info) {
                const raw = getEntryFileName(info.name) || info.name;
                const name = raw && cleanFileName(raw);
                return name
                  ? `${assetsDir}/${name}-[hash].js`
                  : `${assetsDir}/_[hash].js`;
              },
              chunkFileNames: isSSRBuild
                ? `_[hash].js`
                : `${assetsDir}/_[hash].js`,
            },
            rolldownOutputOptions,
          );
        }

        shouldEmptyOutDir = config.build?.emptyOutDir ?? true;

        const pluginConfig = (await adapter?.viteConfig?.(config)) || {};

        pluginConfig.ssr ??= {};
        pluginConfig.ssr.noExternal ??= /@marko\/run($|\/)/;

        const devSourcemap = config.dev?.sourcemap;
        if (!readsDevCssSourcemap(this.meta.viteVersion)) {
          pluginConfig.css ??= {};
          pluginConfig.css.devSourcemap ??= true;
        } else if (
          typeof devSourcemap !== "boolean" &&
          devSourcemap?.css === undefined
        ) {
          pluginConfig.dev ??= {};
          pluginConfig.dev.sourcemap ??= {};
          if (typeof pluginConfig.dev.sourcemap !== "boolean") {
            pluginConfig.dev.sourcemap.css ??= true;
          }
        }

        pluginConfig.build ??= {};
        pluginConfig.build.outDir ??= outDir;
        pluginConfig.build.assetsDir ??= assetsDir;
        pluginConfig.build.copyPublicDir ??= !isSSRBuild;
        pluginConfig.build.ssrEmitAssets ??= false;
        pluginConfig.build.emptyOutDir ??= false;
        pluginConfig.build.rolldownOptions ??= {};
        if (rolldownOutputOptions) {
          pluginConfig.build.rolldownOptions.output = mergeOutputOptions(
            rolldownOutputOptions,
            pluginConfig.build.rolldownOptions.output,
          );
        }
        pluginConfig.build.sourcemap ??=
          config.build?.sourcemap ?? (isBuild && !isSSRBuild);

        pluginConfig.build.modulePreload ??= {};
        if (typeof pluginConfig.build.modulePreload !== "boolean") {
          pluginConfig.build.modulePreload.polyfill = false;
        }

        pluginConfig.optimizeDeps ??= {};
        if (!config.optimizeDeps?.entries) {
          pluginConfig.optimizeDeps.entries = [
            `${normalizePath(path.relative(root, routesDir))}/**/*+{page,layout}.marko`,
            "!**/__snapshots__/**",
            "!**/__tests__/**",
            "!**/coverage/**",
          ];
        }

        if (isBuild && !config.build?.target) {
          pluginConfig.build.target = getBrowserslistTargets(root);
        }

        if (isBuild) {
          pluginConfig.logLevel ??= "warn";

          pluginConfig.define ??= {};
          pluginConfig.define["process.env.NODE_ENV"] ??= "'production'";
        }

        if (patches) {
          // The router requests run's patch URLs, unless the adapter's host has each page's patch as a file.
          pluginConfig.define ??= {};
          pluginConfig.define.MARKO_RUN_PATCH_FILES ??= "false";
          patchFiles = pluginConfig.define.MARKO_RUN_PATCH_FILES !== "false";
        }

        return setExternalPluginOptions(pluginConfig, opts);
      },
      configEnvironment(name, envConfig, env) {
        // `@marko/run/router` resolves to a virtual module, so no
        // environment's dependency scan may load it (or its graph) from disk.
        const optimizeDeps: NonNullable<typeof envConfig.optimizeDeps> = {
          exclude: ["@marko/run/router"],
        };

        if (env.command !== "build") {
          // Since vite 8.1.4 a client dep discovered before the optimizer
          // finishes init keeps a permanently stale hash under multi-environment
          // plugins (e.g. @cloudflare/vite-plugin), 504ing every request for it.
          if (name === "client") {
            optimizeDeps.ignoreOutdatedRequests =
              envConfig.optimizeDeps?.ignoreOutdatedRequests ?? true;
          }
          return { optimizeDeps };
        }

        // Vite drops top-level `resolve.conditions` for non-client environments,
        // so the SSR build has to be pinned here or it keeps Vite's defaults.
        if (envConfig.resolve?.conditions) {
          return { optimizeDeps };
        }

        return {
          optimizeDeps,
          resolve: {
            // `import`/`require` are omitted: Vite appends whichever matches the
            // importer, and listing both resolves `require`-first packages to CJS.
            conditions: [
              "module",
              env.isSsrTargetWebworker ||
              (envConfig.consumer ?? name) === "client"
                ? "browser"
                : "node",
              "production",
              "default",
            ],
          },
        };
      },
      configResolved(config) {
        resolvedConfig = config;
        const {
          ssr,
          rolldownOptions: { input },
        } = config.build;
        if (typeof ssr === "string") {
          ssrEntryFiles = [ssr];
        } else if (typeof input === "string") {
          ssrEntryFiles = [input];
        } else if (Array.isArray(input)) {
          ssrEntryFiles = input;
        } else if (input) {
          ssrEntryFiles = Object.values(input);
        } else {
          ssrEntryFiles = [];
        }

        const baseError = config.logger.error;
        config.logger.error = function (msg, options) {
          if (!options?.error?.message) {
            baseError.call(this, msg, options);
          } else if (!seenErrors.has(options.error.message)) {
            seenErrors.add(options.error.message);
            console.error(
              buildErrorMessage(options.error, [
                `\x1b[31;1m${options.error.message}\x1b[0m`,
              ]),
            );
          }
        };
      },
      configureServer(_server) {
        devServer = _server;
        devServer.watcher
          .on("all", async (type, filename) => {
            seenErrors.clear();
            const routableFileType = matchRoutableFile(
              path.parse(filename).base,
            );
            if (
              (filename.startsWith(resolvedRoutesDir) && routableFileType) ||
              filename === runtimeInclude
            ) {
              if (
                type === "add" ||
                type === "unlink" ||
                (type === "change" &&
                  (routableFileType === RoutableFileTypes.Handler ||
                    routableFileType === RoutableFileTypes.Middleware ||
                    filename === runtimeInclude))
              ) {
                const staleFiles = new Set(virtualFiles.keys());
                invalidateVirtualFiles();

                // Only a change leaves a live module chain to poke. A delete
                // takes its chain, and an add can leave a stale one behind.
                const module =
                  type === "change"
                    ? devServer.moduleGraph.getModuleById(filename)
                    : undefined;
                const importers = module && getImporters(module, filename);
                if (importers?.size) {
                  for (const file of importers) {
                    devServer.watcher.emit("change", file);
                  }
                } else {
                  // Rebuild before emitting: a restored route's entry must be
                  // evicted too, and only the fresh map knows its key.
                  try {
                    await buildVirtualFiles();
                  } catch {
                    // Nothing awaits this listener; the next request's
                    // renderVirtualFiles surfaces the build error instead.
                  }
                  for (const file of virtualFiles.keys()) {
                    staleFiles.add(file);
                  }
                  for (const file of staleFiles) {
                    if (!file.endsWith(".marko")) {
                      devServer.watcher.emit("change", file);
                    }
                  }
                }
              }
            }
          })
          .unwatch(typesDir + "/*");
      },
      async buildStart(_options) {
        if (isSSRBuild && shouldEmptyOutDir) {
          if (fs.existsSync(outputDir)) {
            fs.rmSync(outputDir, { recursive: true });
          }
        }

        if (isBuild && !isSSRBuild) {
          // The SSR build that ran previously generated the routes and code.
          try {
            routeData = await store.read();
          } catch {
            this.error(
              `You must run the "ssr" build before the "browser" build.`,
            );
          }

          routes = routeData.routes;
          times = routeData.times;
          for (const { key, code } of routeData.files) {
            virtualFiles.set(key, code);
          }

          buildVirtualFilesResult = Promise.resolve(routes);
          renderVirtualFilesResult = Promise.resolve();
          nativeMagicString = await isNativeMagicStringEnabled(this);
        }
      },
      async resolveId(importee, importer) {
        let virtualFilePath: string | undefined;
        const isDevEntry =
          !isBuild &&
          !!importer &&
          (importer === devEntryFile ||
            normalizePath(importer) === devEntryFilePosix);

        if (importee === "@marko/run/router") {
          // In dev, module imports get the runtime facade, which defers to
          // the __marko_run__ global so app code reachable from middleware
          // can't create an evaluation cycle with the generated router.
          // The facade's own import loads the router where no dev entry ran.
          if (
            isBuild ||
            !importer ||
            isDevEntry ||
            importer === routerFacadeId
          ) {
            return normalizePath(path.resolve(root, ROUTER_FILENAME));
          }
          const facade = await this.resolve(
            path.resolve(__dirname, "../runtime/router"),
            importer,
            { skipSelf: true },
          );
          routerFacadeId = facade?.id;
          return facade;
        } else if (
          importee.endsWith(".marko") &&
          importee.includes(relativeEntryFilesDirPosix)
        ) {
          if (!importee.startsWith(root)) {
            importee = path.resolve(root, "." + importee);
          }
        } else if (importee.startsWith(virtualFilePrefix)) {
          virtualFilePath = importee.slice(virtualFilePrefix.length + 1);
          importee = path.resolve(root, virtualFilePath);
        } else if (
          isDevEntry &&
          importee.startsWith(`/${markoRunFilePrefix}`)
        ) {
          importee = path.resolve(root, "." + importee);
        }

        importee = normalizePath(importee);

        if (!buildVirtualFilesResult) {
          await buildVirtualFiles();
        }
        if (virtualFiles.has(importee)) {
          return importee;
        } else if (virtualFilePath) {
          const filePath = path.resolve(__dirname, "..", virtualFilePath);
          return await this.resolve(filePath, importer, {
            skipSelf: true,
          });
        }
      },
      async load(id) {
        if (!renderVirtualFilesResult || virtualFiles.has(id)) {
          // Virtual files hold empty placeholders until rendering completes, and
          // the bundler can ask for one while it is still in flight.
          await renderVirtualFiles(this);
        }
        if (virtualFiles.has(id)) {
          return virtualFiles.get(id)!;
        } else if (id.startsWith(entryFilesDirPosix)) {
          // A stale importer can still reload a deleted route's template id, and
          // answering `undefined` fails every SSR request. Derived entries pass.
          if (
            id.endsWith(".marko") &&
            !id.endsWith(".server-entry.marko") &&
            !id.endsWith(".client-entry.marko") &&
            !fs.existsSync(id)
          ) {
            return "";
          }
        } else if (/[/\\]__marko-run__[^?/\\]+\.(js|marko)$/.exec(id)) {
          return "";
        }
      },
    },
    ...markoVitePlugin(markoVitePluginOptions),
    {
      name: `${PLUGIN_NAME_PREFIX}:post`,
      enforce: "post",

      async transform(code) {
        // Only direct `Run.href(...)` calls are supported in client code:
        // aliasing or destructuring `Run` breaks in production (won't fix).
        if (
          isSSRBuild ||
          !code.includes("Run.href") ||
          (!isBuild && this.environment.config.consumer !== "client")
        ) {
          return;
        }

        let result!: HrefReplacements;
        try {
          result = findHrefReplacements(code, this.parse(code, { lang: "js" }));
          const { replacements, error } = result;

          if (!error && replacements.length) {
            const helpers = new Map<string, string>();
            const { RolldownMagicString } = await loadViteRolldown();
            const s = new RolldownMagicString(code);
            for (const replacement of replacements) {
              for (const { start, end, code } of replacement.edits) {
                if (code) {
                  s.overwrite(start, end, code);
                } else {
                  s.remove(start, end);
                }
              }
              if (replacement.helper) {
                helpers.set(replacement.helper, replacement.local);
              }
            }

            if (helpers.size) {
              s.prepend(
                `import { ${[...helpers].map(([helper, local]) => (helper === local ? helper : `${helper} as ${local}`)).join(", ")} } from "virtual:marko-run/runtime/url-builder";`,
              );
            }
            return nativeMagicString
              ? { code: s }
              : {
                  code: s.toString(),
                  map: s.generateMap({ hires: "boundary" }).toString(),
                };
          }
        } catch (error) {
          // The module ships unoptimized with the client runtime for `Run`,
          // but a regression in this pass must not be invisible.
          this.warn(`Run.href optimization failed: ${error}`);
          return {
            // Appended: imports still run before the body, and no position moves.
            code: code + '\nimport "virtual:marko-run/runtime/client";',
            map: null,
          };
        }

        if (result.error) this.error(result.error.message, result.error.pos);
        return null;
      },

      generateBundle(options, bundle) {
        if (options.sourcemap && options.sourcemap !== "inline") {
          // Drop source maps whose source file is not in the bundle.
          for (const key of Object.keys(bundle)) {
            if (key.endsWith(".map") && !bundle[key.slice(0, -4)]) {
              delete bundle[key];
            }
          }
        }
      },
      async writeBundle(options, bundle) {
        if (isSSRBuild) {
          const builtEntries = Object.values(bundle).reduce<string[]>(
            (acc, item) => {
              if (item.type === "chunk" && item.isEntry) {
                acc.push(path.join(options.dir!, item.fileName));
              }
              return acc;
            },
            [],
          );

          routeData = {
            routes,
            files: [],
            times,
            builtEntries,
            sourceEntries: ssrEntryFiles,
          };
          for (const [key, code] of virtualFiles) {
            routeData.files.push({ key, code });
          }

          store.write(routeData);

          await opts?.emitRoutes?.(routes.list);
        } else {
          logRoutesTable(
            routes,
            [...externalRoutes],
            bundle,
            patches ? path.join(entryFilesDir, patchAppFilename) : undefined,
          );
        }
      },
      async closeBundle() {
        if (isBuild && !isSSRBuild) {
          if (fs.existsSync(entryFilesDir)) {
            fs.rmSync(entryFilesDir, { recursive: true });
          }

          if (adapter?.buildEnd && routes) {
            await adapter.buildEnd({
              routes,
              config: resolvedConfig,
              builtEntries: routeData.builtEntries,
              sourceEntries: routeData.sourceEntries,
              patches: patches
                ? { patchPathname, patchFilePath, filePagePath }
                : undefined,
            });
          }
        }
      },
    },
  ];
}

export async function getPackageData(dir: string): Promise<PackageData | null> {
  do {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      return JSON.parse(await fs.promises.readFile(pkgPath, "utf-8"));
    }
  } while (dir !== (dir = path.dirname(dir)));
  return null;
}

export async function resolveAdapter(
  root: string,
  options?: Options,
  log?: boolean,
): Promise<Adapter | null> {
  if (options && options.adapter !== undefined) {
    return options.adapter;
  }
  const pkg = await getPackageData(root);
  if (pkg) {
    let dependencies = pkg.dependencies ? Object.keys(pkg.dependencies) : [];
    if (pkg.devDependencies) {
      dependencies = dependencies.concat(Object.keys(pkg.devDependencies));
    }

    for (const name of dependencies) {
      if (
        name.startsWith("@marko/run-adapter") ||
        name.indexOf("marko-run-adapter") !== -1
      ) {
        try {
          const module = await import(/* @vite-ignore */ name);
          log &&
            debug(
              `Using adapter ${name} listed in your package.json dependencies`,
            );
          return module.default();
        } catch (err) {
          log && debug(`Attempt to use package '${name}' failed %O`, err);
        }
      }
    }
  }

  const defaultAdapter = "@marko/run/adapter";
  const module = await import(/* @vite-ignore */ defaultAdapter);
  log && debug("Using default adapter");
  return module.default();
}

export function isPluginIncluded(config: ResolvedConfig) {
  return !!getPlugin(config);
}

export function getApi(config: ResolvedConfig) {
  const plugin = getPlugin(config);
  if (!plugin) {
    throw new Error("Marko Run vite plugin not found");
  }
  return plugin.api!;
}

export const defaultConfigPlugin: Plugin = {
  name: `${PLUGIN_NAME_PREFIX}:defaults`,
  enforce: "pre",
  config(config) {
    return {
      server: {
        port: config.server?.port ?? defaultPort,
      },
      preview: {
        port: config.preview?.port ?? defaultPort,
      },
    };
  },
};

function getBrowserslistTargets(path: string) {
  const browserslistTarget = browserslist(undefined, { path });
  if (browserslistTarget.length) {
    const versions = new Map<string, number>();
    for (const target of resolveToEsbuildTarget(browserslistTarget, {
      printUnknownTargets: false,
    })) {
      const index = /\d/.exec(target)?.index;
      if (index) {
        const browser = target.slice(0, index);
        const version = Number(target.slice(index));
        const existingVersion = versions.get(browser);
        if (!existingVersion || version < existingVersion) {
          versions.set(browser, version);
        }
      }
    }
    if (versions.size) {
      const targets = [];
      for (const [browser, version] of versions) {
        targets.push(browser + version);
      }
      return targets;
    }
  }
}

function mergeOutputOptions(
  defaults: Rolldown.OutputOptions | Rolldown.OutputOptions[],
  existing: Rolldown.OutputOptions | Rolldown.OutputOptions[] | undefined,
): Rolldown.OutputOptions | Rolldown.OutputOptions[] {
  if (!existing) {
    return defaults;
  } else if (Array.isArray(existing)) {
    return existing.map((options) => ({
      ...defaults,
      ...options,
    }));
  }
  return {
    ...defaults,
    ...existing,
  };
}

/** Vite 8.4 replaces `css.devSourcemap` with `dev.sourcemap.css`. */
function readsDevCssSourcemap(viteVersion: string) {
  const [major, minor] = viteVersion.split(".").map(Number);
  return major > 8 || (major === 8 && minor >= 4);
}

async function globFileExists(root: string, pattern: string) {
  return (await glob(pattern, { root })).length > 0;
}

async function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
}

const markoEntryFileRegex = /([^/\\]+)\.marko$/;
function getEntryFileName(file: string | undefined | null) {
  const match = file && markoEntryFileRegex.exec(file);
  return match ? match[1] : undefined;
}

function cleanFileName(name: string) {
  return name
    .replace(/\.[^/.]+$/, "")
    .replace(/[^a-zA-Z0-9._[\]-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

function getPlugin(config: ResolvedConfig):
  | Plugin<{
      addExternalRoutes(routes: ExternalRoutes): () => void;
    }>
  | undefined {
  return config.plugins.find(
    (plugin) => plugin.name === `${PLUGIN_NAME_PREFIX}:pre`,
  );
}

function getImporters(
  module: ModuleNode,
  fileName: string,
  seen: Set<string> = new Set(),
) {
  for (const importer of module.importers) {
    if (importer.id && !seen.has(importer.id)) {
      seen.add(importer.id);
      getImporters(importer, fileName, seen);
    }
  }
  return seen;
}
