import markoVitePlugin, { type Options as MarkoViteOptions } from "@marko/vite";
import browserslist from "browserslist";
import { createHash } from "crypto";
import createDebug from "debug";
import fs from "fs";
import path from "path";
import {
  buildErrorMessage,
  mergeConfig,
  type Plugin,
  type ResolvedConfig,
  type Rolldown,
  transformWithOxc,
  type ViteBuilder,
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
import { parseExports } from "./utils/ast";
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
import { assertPatchPaths } from "./utils/patch-checks";
import { getRouteVirtualFileName } from "./utils/route";

const debug = createDebug("@marko/run");

const PLUGIN_NAME_PREFIX = "marko-run-vite";
const CLIENT_OUT_DIR = "public";
const ENTRY_FILES_DIR = ".marko-run/entries";
const MIDDLEWARE_FILENAME = `${markoRunFilePrefix}middleware.js`;
const ROUTER_FILENAME = `${markoRunFilePrefix}router.js`;

export const defaultPort = Number(process.env.PORT || 3000);

export default function markoRun(options: Options = {}): Plugin[] {
  if (process.env.STORYBOOK === "true") return markoVitePlugin(options);

  let opts = options;
  let adapterOptions: Options | undefined;
  let adapter: NonNullable<(typeof opts)["adapter"]> | null;
  let trailingSlashes: NonNullable<(typeof opts)["trailingSlashes"]>;
  const markoVitePluginOptions: MarkoViteOptions = {};

  let root: string;
  let resolvedConfig: ResolvedConfig;
  let resolvedRoutesDir: string;
  let entryFilesDir: string;
  let entryFilesDirPosix: string;
  let typesDir: string;
  let isBuild = false;
  let tsConfigExists: boolean | undefined;
  let builtEntries: string[] | undefined;
  let clientBuilt = false;
  // The public folder in one that both builds share.
  let sharedAssetsDir: string | undefined;
  let sourceEntries: string[];
  let devEntryFile: string;
  let devEntryFilePosix: string;
  let routerFacadeId: string | undefined;
  let devServer: ViteDevServer;
  let routes: BuiltRoutes;
  let entryTemplates = new Set<string>();
  let entryTemplateImporters = new Set<string>();
  let patchApp: PatchApp | undefined;
  // Whether the adapter's host has each page's patch as a file (a static build).
  let patchFiles = false;
  let typesFile: string | undefined;
  let runtimeInclude: string | undefined;

  const externalRoutes = new Map<string, ExternalRoutes>();
  const seenErrors = new Set<string>();
  const virtualFiles = new Map<string, string>();
  const writtenEntryTemplates = new Map<string, string>();

  async function emitRoutes() {
    // `opts` has the adapter's callback when the app sets none.
    if (adapterOptions?.emitRoutes !== opts.emitRoutes) {
      await adapterOptions?.emitRoutes?.(routes.list);
    }
    await opts.emitRoutes?.(routes.list);
  }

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
        return parseExports((await transformWithOxc(source, filePath)).code);
      }
      // Anything else (e.g. `.marko`) must compile before it parses as JS.
      const result =
        await devServer.environments.client.transformRequest(filePath);
      return result ? parseExports(result.code) : [];
    }
    const result = await context.load({
      id: filePath,
      resolveDependencies: false,
    });
    return result.exports || [];
  }

  async function getMarkoApiForRoute(
    context: Rolldown.PluginContext,
    route: Route,
  ) {
    const [layout] = route.layouts;
    const info =
      layout && (await loadModule(context, normalizePath(layout.filePath)));
    return info?.meta.markoAPI as string | undefined;
  }

  async function writeTypesFile(routes: BuiltRoutes) {
    if (
      routes &&
      (tsConfigExists ??= [root, process.cwd()].some((dir) =>
        fs.readdirSync(dir).some((name) => /^tsconfig.*\.json$/.test(name)),
      ))
    ) {
      const filepath = path.join(typesDir, "routes.d.ts");

      const data = await renderRouteTypeInfo(routes, typesDir, adapter);

      if (data !== typesFile || !fs.existsSync(filepath)) {
        await fs.promises.mkdir(typesDir, { recursive: true });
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
        if (opts.patches) {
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
          if (route.templateFilePath && !patchApp) {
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
          if (route.templateFilePath && !patchApp) {
            entryTemplates.add(normalizePath(route.templateFilePath));
          }
        }

        if (routes.middleware.length) {
          virtualFiles.set(path.posix.join(root, MIDDLEWARE_FILENAME), "");
        }
        virtualFiles.set(path.posix.join(root, ROUTER_FILENAME), "");

        for (const externalRoute of externalRoutes.values()) {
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
    if (fs.mkdirSync(entryFilesDir, { recursive: true })) {
      // Keeps the folder out of git, as a dev server leaves it behind.
      fs.writeFileSync(path.join(entryFilesDir, ".gitignore"), "*\n");
    }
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
        fs.rmSync(entryFilesDir, { recursive: true, force: true });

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
          if (!patchFiles) {
            assertPatchPaths(routes, readUrlPaths(resolvedConfig.publicDir));
          }
          writeTemplate(patchApp.filePath, renderPatchApp(routes, patchApp));
        }
        // A removed page's template may be cached as empty, so it counts as
        // changed if the page returns.
        for (const filePath of writtenEntryTemplates.keys()) {
          if (!fs.existsSync(filePath)) writtenEntryTemplates.set(filePath, "");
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
        if (!isBuild) {
          await emitRoutes();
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

  return [
    defaultConfigPlugin,
    {
      name: `${PLUGIN_NAME_PREFIX}:pre`,
      enforce: "pre",
      sharedDuringBuild: true,
      api: {
        addExternalRoutes(routes: ExternalRoutes) {
          externalRoutes.set(routes.name, routes);
          return () => {
            if (externalRoutes.get(routes.name) === routes)
              externalRoutes.delete(routes.name);
          };
        },
      },
      async config(config, env) {
        const externalPluginOptions = getExternalPluginOptions(config);
        // Vite can call this again, so it starts from the app's options.
        opts = externalPluginOptions
          ? mergeConfig(options, externalPluginOptions)
          : options;

        root = normalizePath(path.resolve(config.root || ""));
        isBuild = env.command === "build";
        adapter = await resolveAdapter(
          root,
          opts,
          config.logLevel !== "silent",
        );

        if (adapter) {
          adapter.configure?.({
            ...getExternalAdapterOptions(config),
            root,
            isBuild,
          });
          adapterOptions = await adapter.pluginOptions?.({ ...opts });
          if (adapterOptions) opts = mergeConfig(adapterOptions, opts);
        }

        trailingSlashes = opts.trailingSlashes || "RedirectWithout";
        markoVitePluginOptions.translator = opts.translator;
        markoVitePluginOptions.runtimeId = opts.runtimeId;
        markoVitePluginOptions.basePathVar = opts.basePathVar;
        markoVitePluginOptions.patches = opts.patches;
        markoVitePluginOptions.isEntry = (importee, importer) => {
          return (
            entryTemplates.has(importee) ||
            entryTemplateImporters.has(importer) ||
            adapter?.isEntryTemplate?.({ template: importee, importer }) ||
            opts.isEntry?.(importee, importer) ||
            false
          );
        };

        resolvedRoutesDir = path.resolve(root, opts.routesDir || "src/routes");
        typesDir = path.join(root, ".marko-run");

        devEntryFile = path.join(root, "index.html");
        devEntryFilePosix = normalizePath(devEntryFile);

        const pluginConfig = (await adapter?.viteConfig?.(config)) || {};

        pluginConfig.ssr ??= {};
        pluginConfig.ssr.noExternal ??= /@marko\/run($|\/)/;

        const devSourcemap = config.dev?.sourcemap;
        if (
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
        pluginConfig.build.modulePreload ??= {};
        if (typeof pluginConfig.build.modulePreload !== "boolean") {
          pluginConfig.build.modulePreload.polyfill = false;
        }

        pluginConfig.optimizeDeps ??= {};
        if (config.optimizeDeps?.entries === undefined) {
          pluginConfig.optimizeDeps.entries ??= [
            `${normalizePath(path.relative(root, resolvedRoutesDir)) || "."}/**/*+{page,layout}.marko`,
            "!**/__snapshots__/**",
            "!**/__tests__/**",
            "!**/coverage/**",
          ];
        }

        if (isBuild) {
          // Once Vite inherits build.outDir into the client, a shared directory
          // is indistinguishable from an omitted client outDir.
          if (
            pluginConfig.build.outDir == null &&
            config.environments?.client?.build?.outDir == null
          ) {
            const environments = (pluginConfig.environments ??= {});
            const client = (environments.client ??= {});
            const build = (client.build ??= {});
            build.outDir ??= path.join(
              config.build?.outDir || "dist",
              CLIENT_OUT_DIR,
            );
          }
          pluginConfig.logLevel ??= "warn";
          pluginConfig.define ??= {};
          pluginConfig.define["process.env.NODE_ENV"] ??= "'production'";
        }

        if (opts.patches) {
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

        if (env.command !== "build") return { optimizeDeps };

        if (name === "ssr" || name === "client") {
          const client = name === "client";
          // Vite can share these objects with the top-level config and other environments.
          const build = (envConfig.build = { ...envConfig.build });
          const assetsDir = build.assetsDir || "assets";
          // Never in the assets folder, which is public even when builds share one.
          const codeDir = client ? `${assetsDir}/` : "";
          if (client) build.target ??= getBrowserslistTargets(root);
          build.copyPublicDir ??= client;
          build.sourcemap ??= client;
          const options = (build.rolldownOptions = {
            ...build.rolldownOptions,
          });
          options.output = mergeOutputOptions(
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
                return `${codeDir}${name ? `${name}-` : "_"}[hash].js`;
              },
              chunkFileNames: `${codeDir}_[hash].js`,
            },
            options.output,
          );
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
        const { ssr, client } = config.environments;
        entryFilesDir = path.join(
          root,
          ENTRY_FILES_DIR,
          getEntryFilesKey(config.command, root, ssr.build.outDir),
        );
        entryFilesDirPosix = normalizePath(entryFilesDir);
        if (isBuild) {
          const serverDir = path.resolve(root, ssr.build.outDir);
          const publicDir = path.resolve(root, client.build.outDir);
          // The client build would empty this folder, and hosts publish all of it.
          if (serverDir.startsWith(publicDir + path.sep)) {
            throw new Error(
              `The server build folder "${normalizePath(path.relative(root, serverDir))}" is inside the public client folder "${normalizePath(path.relative(root, publicDir))}". Move one of them with \`environments.ssr.build.outDir\` or \`environments.client.build.outDir\`, for example to "dist/server" and "dist/client".`,
            );
          }
          // The server builds first and handles cleanup for a shared directory.
          sharedAssetsDir = undefined;
          if (serverDir === publicDir) {
            client.build.emptyOutDir = false;
            sharedAssetsDir = path.posix.join(
              client.build.assetsDir || "assets",
              "/",
            );
          }
          ssr.define = {
            ...ssr.define,
            "import.meta.env.MARKO_RUN_PUBLIC_DIR": JSON.stringify(
              normalizePath(path.relative(serverDir, publicDir)),
            ),
          };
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
      hotUpdate({ type, file }) {
        // A removed route must leave the generated router before the SSR
        // runner imports it again. The watcher reloads the rebuilt modules.
        if (
          type === "delete" &&
          this.environment.name === "ssr" &&
          file.startsWith(normalizePath(resolvedRoutesDir) + "/") &&
          matchRoutableFile(path.basename(file))
        )
          return [];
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
                const importers = new Set<string>();
                if (type === "change") {
                  for (const name in devServer.environments) {
                    const graph = devServer.environments[name].moduleGraph;
                    const mod = graph.getModuleById(filename);
                    if (mod) {
                      const seen = new Set(mod.importers);
                      for (const node of seen) {
                        if (node.id) importers.add(node.id);
                        for (const importer of node.importers)
                          seen.add(importer);
                      }
                    }
                  }
                }
                if (importers.size) {
                  // After a syntax error the router only throws, so it has no
                  // imports that lead here.
                  importers.add(path.posix.join(root, ROUTER_FILENAME));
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
                    devServer.watcher.emit("change", file);
                  }
                }
              }
            }
          })
          .unwatch(typesDir + "/*");
      },
      buildStart() {
        if (!isBuild) return;
        if (this.environment.name === "ssr") {
          invalidateVirtualFiles();
          builtEntries = undefined;
          const {
            ssr,
            rolldownOptions: { input = this.environment.config.input },
          } = this.environment.config.build;
          if (typeof ssr === "string") sourceEntries = [ssr];
          else if (typeof input === "string") sourceEntries = [input];
          else if (Array.isArray(input)) sourceEntries = input;
          else sourceEntries = input ? Object.values(input) : [];
        } else if (this.environment.name === "client") {
          clientBuilt = false;
          if (!builtEntries)
            this.error(
              "Build the server before the client with marko-run build or vite build --app.",
            );
        }
      },
      resolveId: {
        filter: { id: /^@marko\/run\/router|^virtual:marko-run|__marko-run__/ },
        async handler(importee, importer) {
          let virtualFilePath: string | undefined;
          const isDevEntry =
            !isBuild &&
            !!importer &&
            (importer === devEntryFile ||
              normalizePath(importer) === devEntryFilePosix);

          // On full reload the SSR runner requests the resolved extension.
          if (
            importee === "@marko/run/router" ||
            (!isBuild && importee === "@marko/run/router.js")
          ) {
            // In dev, app code gets a facade, so it can't form an import cycle with the
            // router. The facade's own import loads the router where no dev entry ran.
            if (
              isBuild ||
              !importer ||
              isDevEntry ||
              importer === routerFacadeId
            ) {
              return normalizePath(path.resolve(root, ROUTER_FILENAME));
            }
            const facade = await this.resolve(
              path.resolve(import.meta.dirname, "../runtime/router"),
              importer,
              { skipSelf: true },
            );
            routerFacadeId = facade?.id;
            return facade;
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
            const filePath = path.resolve(
              import.meta.dirname,
              "..",
              virtualFilePath,
            );
            return await this.resolve(filePath, importer, {
              skipSelf: true,
            });
          }
        },
      },
      async load(id) {
        const isVirtualFile = /[/\\]__marko-run__[^?/\\]+\.js$/.test(id);
        if (
          isVirtualFile ||
          id.startsWith(entryFilesDirPosix) ||
          (isBuild && !renderVirtualFilesResult)
        ) {
          // These are missing or empty until rendering completes, and one can be
          // asked for while it is still in flight.
          await renderVirtualFiles(this);
        } else {
          // Finds the entry templates. Rendering loads the layouts, so one that
          // waited for it here would never finish.
          await buildVirtualFiles();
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
        } else if (isVirtualFile) {
          return "";
        }
      },
    },
    ...markoVitePlugin(markoVitePluginOptions),
    {
      name: `${PLUGIN_NAME_PREFIX}:post`,
      enforce: "post",
      sharedDuringBuild: true,

      config(config) {
        // The adapter needs the server entries even if the client has its own input.
        if (isBuild && !config.builder?.buildApp) {
          return { builder: { buildApp } };
        }
      },

      transform: {
        filter: { code: /Run\.href/ },
        async handler(code, _id, meta) {
          if (this.environment.config.consumer !== "client") return;
          let result!: HrefReplacements;
          try {
            result = findHrefReplacements(
              code,
              meta.ast ?? this.parse(code, { lang: "js" }),
            );
            const { replacements, error } = result;

            if (!error && replacements.length) {
              const helpers = new Map<string, string>();
              const native = meta.magicString;
              const s =
                native ?? new (await import("magic-string")).default(code);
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
              return native
                ? { code: native }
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
        },
      },

      generateBundle(options, bundle) {
        if (sharedAssetsDir && this.environment.name === "ssr") {
          for (const file in bundle) {
            if (
              bundle[file].type === "chunk" &&
              file.startsWith(sharedAssetsDir)
            ) {
              this.error(
                `Your assets folder would publish your server code, because "${this.environment.config.build.outDir}" holds both builds and the server would write "${file}". Name server files outside "${sharedAssetsDir}", or build the client to its own folder with \`environments.client.build.outDir\`.`,
              );
            }
          }
        }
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
        if (this.environment.name === "ssr") {
          builtEntries = [];
          for (const fileName in bundle) {
            const item = bundle[fileName];
            if (item.type === "chunk" && item.isEntry) {
              builtEntries.push(path.join(options.dir!, item.fileName));
            }
          }
          await emitRoutes();
        } else if (this.environment.name === "client") {
          clientBuilt = true;
          logRoutesTable(
            routes,
            [...externalRoutes.values()],
            bundle,
            patchApp?.filePath,
          );
        }
      },
      async closeBundle() {
        if (!isBuild) return;
        const { name } = this.environment;
        // The client still needs what a successful server build generated.
        if (name === "client" || (name === "ssr" && !builtEntries)) {
          fs.rmSync(entryFilesDir, { recursive: true, force: true });
          removeEmptyDirs(path.dirname(entryFilesDir), typesDir);
        }

        if (name === "client") {
          // This hook also runs when the build failed.
          if (clientBuilt && adapter?.buildEnd && routes && builtEntries) {
            await adapter.buildEnd({
              routes,
              config: this.environment.config,
              builtEntries,
              sourceEntries,
              patches: patchApp && {
                patchPathname,
                patchFilePath,
                filePagePath,
              },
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

async function buildApp(builder: ViteBuilder) {
  const { ssr, client } = builder.environments;
  if (!ssr || !client) return;
  await builder.build(ssr);
  for (const env of Object.values(builder.environments)) {
    if (env !== client && env !== ssr) await builder.build(env);
  }
  await builder.build(client);
}

/** The `build.target` name for each browserslist name that has one. */
const targetBrowsers: Record<string, string | undefined> = {
  and_chr: "chrome",
  and_ff: "firefox",
  android: "chrome",
  chrome: "chrome",
  edge: "edge",
  firefox: "firefox",
  ie: "ie",
  ios_saf: "ios",
  node: "node",
  opera: "opera",
  safari: "safari",
};

function getBrowserslistTargets(path: string) {
  const versions = new Map<string, number>();
  for (const entry of browserslist(undefined, { path })) {
    const [name, range] = entry.split(" ");
    const browser = targetBrowsers[name];
    // The low end of a range like `13.4-13.7`.
    const version = range === "all" ? 1 : parseFloat(range);
    if (browser && version < (versions.get(browser) ?? Infinity)) {
      versions.set(browser, version);
    }
  }
  if (versions.size) {
    return [...versions].map(([browser, version]) => browser + version);
  }
}

function mergeOutputOptions(
  defaults: Rolldown.OutputOptions,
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

/**
 * Names the folder an app's entries are generated in. A dev server and builds to
 * other outputs can run at once, so each has its own. It is the same every time
 * because module ids, and so asset names, include it.
 */
function getEntryFilesKey(command: string, root: string, outDir: string) {
  const output = normalizePath(path.relative(root, path.resolve(root, outDir)));
  const hash = createHash("sha256").update(output).digest("hex").slice(0, 8);
  return `${command}-${hash}`;
}

function removeEmptyDirs(...dirs: string[]) {
  try {
    for (const dir of dirs) fs.rmdirSync(dir);
  } catch {
    // It still holds the generated types or another build's entries.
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
