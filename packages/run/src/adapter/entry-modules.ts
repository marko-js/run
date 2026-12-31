import { setTimeout as delay } from "timers/promises";
import {
  isRunnableDevEnvironment,
  type RunnableDevEnvironment,
  type ViteDevServer,
} from "vite";
import { ssrModuleExportsKey } from "vite/module-runner";

import { getDevGlobal } from "./dev-server";

/** The modules a custom dev entry imports, directly or not. */
export interface EntryModules {
  /** The URL of each module, by its id. */
  urls: ReadonlyMap<string, string>;
  /** Resolves once the entry has run, or never when it fails. */
  ran: Promise<void>;
  /** Waits for the entry to load a module, and tells whether routes can use its copy. */
  canShare(id: string): Promise<boolean>;
  /** Gets the entry's copy of a module. */
  load(id: string): Promise<Record<string, unknown>>;
}

/**
 * Runs a custom dev entry. Its modules are shared with the routes, whose own
 * servers would otherwise run them a second time.
 */
export async function runDevEntry(env: RunnableDevEnvironment, entry: string) {
  const { runner } = env;
  const urls = await findModules(env, entry);
  const getCopy = (id: string) => runner.evaluatedModules.getModuleById(id);
  const deadline = Date.now() + 5000;
  let running = true;
  let onRan: () => void;

  getDevGlobal().entryModules = {
    urls,
    ran: new Promise((resolve) => (onRan = resolve)),
    async canShare(id) {
      // Routes can load while the entry still does, and must not run a module
      // before what the entry sets up for it. An entry may also wait for a route.
      const isReady = () => !running || !!getCopy(id)?.evaluated;
      while (!isReady() && Date.now() < deadline) await delay(10);
      return isReady();
    },
    async load(id) {
      return getCopy(id)?.promise || runner.import(urls.get(id)!);
    },
  };

  try {
    await runner.import(entry);
    onRan!();
  } finally {
    running = false;
  }
}

/** Has a server of the routes use the entry's copy of each module until it changes. */
export function shareEntryModules(devServer: ViteDevServer) {
  const { entryModules } = getDevGlobal();
  const { ssr } = devServer.environments;
  if (!entryModules || !isRunnableDevEnvironment(ssr)) return;

  const { urls } = entryModules;
  const { fetchModule, moduleGraph } = ssr;
  let tracked: Promise<unknown> | undefined;
  // Vite only tracks changes to modules it has transformed.
  const track = () =>
    (tracked ||= Promise.allSettled(
      Array.from(urls, async ([id, url]) => {
        await ssr.transformRequest(url);
        const mod = moduleGraph.getModuleById(id)!;
        for (const imported of mod.importedModules) {
          // The router, which the entry has its own of, changes with each route.
          // What has no id is only watched, like a file that CSS imports.
          if (imported.id && !urls.has(imported.id)) {
            imported.importers.delete(mod);
          }
        }
      }),
    ));
  // An entry that fails must not touch the files a worker still serves from.
  entryModules.ran.then(track);

  ssr.fetchModule = async (...args) => {
    const result = await fetchModule.apply(ssr, args);
    if ("code" in result && urls.has(result.id)) {
      await track();
      const canShare = await entryModules.canShare(result.id);
      const mod = moduleGraph.getModuleById(result.id);
      if (
        canShare &&
        !mod?.lastInvalidationTimestamp &&
        !mod?.lastHMRTimestamp
      ) {
        result.code = `const entryModule = await globalThis.__marko_run_dev__.entryModules.load(${JSON.stringify(result.id)});
for (const name in entryModule) {
  Object.defineProperty(${ssrModuleExportsKey}, name, { enumerable: true, configurable: true, get: () => entryModule[name] });
}`;
      }
    }
    return result;
  };
}

async function findModules(env: RunnableDevEnvironment, entry: string) {
  const urls = new Map<string, string>();
  async function visit(url: string) {
    // Running the entry reports what fails to transform.
    await env.transformRequest(url).catch(() => {});
    const mod = await env.moduleGraph.getModuleByUrl(url);
    if (!mod?.id || urls.has(mod.id)) return;
    urls.set(mod.id, mod.url);
    await Promise.all(Array.from(mod.importedModules, ({ url }) => visit(url)));
  }
  await visit(entry);
  return urls;
}
