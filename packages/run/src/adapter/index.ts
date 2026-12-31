import type { Worker } from "cluster";
import fs from "fs";
import inspector from "inspector";
import type { AddressInfo } from "net";
import path from "path";
import type { ResolvedConfig } from "vite";

import type { Adapter } from "../vite";
import { resolveAdapter as pluginResolveAdapter } from "../vite/plugin";
import {
  closeServer,
  getInspectOptions,
  killWorker,
  loadEnv,
  retireWorker,
  type SpawnedServer,
  spawnServer,
  spawnServerWorker,
  waitForWorker,
  withTimeout,
} from "../vite/utils/server";
import {
  createDevServer,
  type GetEntryHandler,
  type MarkoRunDev,
} from "./dev-server";
import type { NodeMiddlewareOptions } from "./middleware";
import { logInfoBox } from "./utils";

export {
  createDevServer,
  createErrorMiddleware,
  createViteDevServer,
  type DevServerOptions,
  type EntryHandler,
  getDevGlobal,
  type GetEntryHandler,
  type MarkoRunDev,
} from "./dev-server";
export { runDevEntry } from "./entry-modules";
export type { Adapter, SpawnedServer };
export { closeServer, closeSpawnedProcess } from "../vite/utils/server";
export type { NodeMiddlewareOptions, NodePlatformInfo } from "./middleware";

export type MarkoRunDevAccessor = () => MarkoRunDev;

import { Server } from "http";
// @ts-expect-error: package ships no types
import parseNodeArgs from "parse-node-args";

import { getExternalPluginOptions } from "../vite/utils/config";

const defaultEntry = path.join(import.meta.dirname, "default-entry");
const loadDevWorker = path.join(import.meta.dirname, "load-dev-worker.mjs");

export async function resolveAdapter(
  config: ResolvedConfig,
): Promise<Adapter | null> {
  const options = getExternalPluginOptions(config);
  return pluginResolveAdapter(config.root, options);
}

export interface BaseAdapterOptions {
  /**
   * Creates the `platform` the dev server passes to route handlers, so it can
   * match what the adapter's deployed entry passes.
   */
  createPlatform?: NodeMiddlewareOptions["createPlatform"];
  /**
   * Has the dev server serve requests through the entry, the adapter's default
   * or a custom one, instead of running it as a server, with the request handler
   * this gets from the loaded entry module. Called again only after the entry is edited.
   */
  getEntryHandler?: GetEntryHandler;
}

export default function adapter(
  adapterOptions: BaseAdapterOptions = {},
): Adapter {
  return {
    name: "base-adapter",

    async getEntryFile() {
      return defaultEntry;
    },

    async startDev({ entry, config, options }) {
      const { port = 3000, envFile } = options;

      globalThis.__marko_run_vite_config__ = config;

      if (entry && entry !== defaultEntry && !adapterOptions.getEntryHandler) {
        const { nodeArgs } = parseNodeArgs(options.args);
        const workers = new Set<Worker>();
        let worker: Worker | undefined;
        let pendingWorker: Worker | undefined;
        let closed = false;

        async function start() {
          const nextWorker = await spawnServerWorker(
            loadDevWorker,
            nodeArgs,
            port,
            envFile,
          );
          if (closed) {
            nextWorker.kill();
            return;
          }
          workers.add(nextWorker);
          nextWorker.once("exit", () => workers.delete(nextWorker));

          // A newer change supersedes a worker that never started listening.
          pendingWorker?.kill();
          pendingWorker = nextWorker;

          nextWorker
            .on("message", (message) => {
              if (
                message === "restart" &&
                (nextWorker === pendingWorker || nextWorker === worker)
              ) {
                // Superseded and failed starts are already logged by the worker.
                start().catch(() => {});
              }
            })
            .send({ type: "start", entry, config });

          try {
            await waitForWorker(nextWorker, port);
          } catch (err) {
            if (nextWorker === pendingWorker) {
              pendingWorker = undefined;
              nextWorker.kill();
              throw err;
            }
            return;
          }

          // A newer start or close() has already killed this worker.
          if (closed || nextWorker !== pendingWorker) {
            return;
          }
          pendingWorker = undefined;
          if (worker) {
            retireWorker(worker);
          }
          worker = nextWorker;
        }

        await start();

        return {
          port,
          async close() {
            closed = true;
            await Promise.allSettled([...workers].map(killWorker));
          },
        };
      }

      const { getEntryHandler } = adapterOptions;
      const devServer = await createDevServer(config, {
        createPlatform: adapterOptions.createPlatform,
        // Without `getEntryHandler`, an entry is a server program and isn't loaded here.
        entry: getEntryHandler && entry,
        getEntryHandler,
      });
      envFile && (await loadEnv(envFile));

      const inspect = getInspectOptions(options.args);
      if (inspect) {
        inspector.open(inspect.port, inspect.host, inspect.wait);
      }

      const listener = await new Promise<Server>((resolve) => {
        const listener = devServer.middlewares.listen(port, () => {
          resolve(listener);
        });
      });

      const address = listener.address() as AddressInfo;

      logInfoBox(`http://localhost:${address.port}`);

      return {
        port: address.port,
        async close() {
          await Promise.allSettled([
            withTimeout(devServer.close(), 500),
            closeServer(listener),
          ]);
        },
      };
    },

    async startPreview({ entry, options }) {
      const { port = 3000, envFile } = options;
      const { nodeArgs } = parseNodeArgs(options.args);
      const args = [...nodeArgs, entry];
      const server = await spawnServer("node", args, port, envFile);

      if (options.entry === defaultEntry) {
        logInfoBox(`http://localhost:${port}`);
      }
      return server;
    },

    buildEnd({ config, sourceEntries }) {
      const { root, publicDir, build, environments } = config;
      if (
        sourceEntries[0] === defaultEntry &&
        build.copyPublicDir &&
        path.resolve(root, build.outDir) ===
          path.resolve(root, environments.ssr.build.outDir) &&
        fs.existsSync(publicDir) &&
        fs.readdirSync(publicDir).length
      ) {
        config.logger.warn(
          `The default server will not serve your public files, because "${build.outDir}" also holds the server code. Build the client to its own folder with \`environments.client.build.outDir\`, or use your own server entry.`,
        );
      }
    },
  };
}
