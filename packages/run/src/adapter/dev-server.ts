import type { IncomingMessage, ServerResponse } from "http";
import path from "path";
import {
  buildErrorMessage,
  type Connect,
  createServer,
  type InlineConfig,
  isRunnableDevEnvironment,
  type Rolldown,
  type ViteDevServer,
} from "vite";

import type { Platform } from "../runtime";
import { getAvailablePort } from "../vite/utils/server";
import { type EntryModules, shareEntryModules } from "./entry-modules";
import logger from "./logger";
import {
  createMiddleware,
  type NodeMiddleware,
  type NodeMiddlewareOptions,
} from "./middleware";
import { prepareError } from "./utils";

interface DevErrorCallback {
  id: string;
  expires: number;
  callback: (ws: WebSocket) => void;
}

export interface MarkoRunDev {
  readonly devServers: ReadonlySet<ViteDevServer>;
  /** Set in the dev worker for a custom entry. */
  entryModules?: EntryModules;
  addDevServer(devServer: ViteDevServer): void;
  deleteDevServer(devServer: ViteDevServer): void;
  clear(): void;
  onClient(res: ServerResponse, callback: (ws: WebSocket) => void): void;
}

declare global {
  var __marko_run_dev__: MarkoRunDev | undefined;
}

export async function createViteDevServer(
  config?: InlineConfig,
  useMiddleware?: (devServer: ViteDevServer) => void,
): Promise<ViteDevServer> {
  let registered: ViteDevServer | undefined;
  const finalConfig = {
    ...config,
    plugins: [
      ...(config?.plugins || []),
      // A config edit restarts Vite with a new server, websocket and
      // middleware stack, so each server is registered and set up here.
      {
        name: "marko-run:dev-server",
        enforce: "post",
        configureServer(devServer) {
          const devGlobal = getDevGlobal();
          if (registered) devGlobal.deleteDevServer(registered);
          devGlobal.addDevServer((registered = devServer));
          return () => {
            devServer.middlewares.use(logger());
            useMiddleware?.(devServer);
          };
        },
      },
    ],
    appType: "custom",
    server: { ...config?.server, middlewareMode: true },
  } satisfies InlineConfig;

  const { cors } = finalConfig.server;
  if (cors === undefined) {
    finalConfig.server.cors = { preflightContinue: true };
  } else if (typeof cors === "object") {
    cors.preflightContinue ??= true;
  }

  // In middleware mode Vite binds its HMR websocket to this fixed port, so a
  // second dev server on the same machine fails to bind and its live reload
  // silently attaches to the first. A config that names no port (nor a server
  // or client port to honor) keeps the default when it is free and gets a
  // free port otherwise.
  const viteDefaultHmrPort = 24678;
  const { hmr } = finalConfig.server;
  if (
    hmr === undefined ||
    hmr === true ||
    (hmr && !hmr.port && !hmr.server && !hmr.clientPort)
  ) {
    finalConfig.server.hmr = {
      ...(typeof hmr === "object" ? hmr : undefined),
      port: await getAvailablePort(viteDefaultHmrPort),
    };
  }

  const devServer = await createServer(finalConfig);
  // Not once it restarts in place, for an env file that shared modules can read.
  shareEntryModules(devServer);
  return devServer;
}

export interface DevServerOptions extends Pick<
  NodeMiddlewareOptions,
  "createPlatform"
> {
  /** A module that serves requests in place of the router. */
  entry?: string;
  /** Gets the handler from the loaded `entry` module. Defaults to its `fetch` export. */
  getEntryHandler?: GetEntryHandler;
}

/** Serves a request in dev the way the deployed entry would. */
export type EntryHandler = (
  request: Request,
  platform: Platform,
) => MaybePromise<Response | void>;

export type GetEntryHandler = (entry: Record<string, any>) => EntryHandler;

type MaybePromise<T> = T | Promise<T>;

/**
 * Creates a dev server that serves the app's routes. In `marko-run dev`, a module
 * that the custom entry also imports is the entry's copy, which `config` doesn't change.
 */
export async function createDevServer(
  config?: InlineConfig,
  options: DevServerOptions = {},
): Promise<ViteDevServer> {
  const {
    entry,
    getEntryHandler = (entry) => entry.fetch,
    ...middlewareOptions
  } = options;
  // Keyed by the loaded module, which Vite replaces only when it is edited.
  const middlewares = new WeakMap<object, NodeMiddleware>();

  return createViteDevServer(config, (devServer) => {
    const { ssr } = devServer.environments;
    if (!isRunnableDevEnvironment(ssr)) {
      throw new Error("The Node dev server needs a runnable SSR environment.");
    }
    devServer.middlewares
      .use(async (req, res, next) => {
        let middleware: NodeMiddleware | undefined;
        try {
          // Installs this app's runtime, updated after route edits, which the entry's
          // own `@marko/run/router` import uses even when Vite doesn't transform it.
          const [router, entryModule] = await Promise.all([
            ssr.runner.import("@marko/run/router"),
            entry && ssr.runner.import(entry),
          ]);
          const module = entryModule || router;
          middleware = middlewares.get(module);
          if (!middleware) {
            const handler: EntryHandler = entryModule
              ? getEntryHandler(entryModule)
              : router.fetch;
            middleware = createMiddleware(
              async (request, platform) => handler(request, platform),
              middlewareOptions,
            );
            middlewares.set(module, middleware);
          }
        } catch (err) {
          return next(err);
        }
        middleware(req, res, next);
      })
      .use(createErrorMiddleware(devServer));
  });
}

let devGlobal: MarkoRunDev | undefined;
export function getDevGlobal(): MarkoRunDev {
  // The dev worker and the entry it runs can each load their own copy of this file.
  devGlobal ||= globalThis.__marko_run_dev__;
  if (!devGlobal) {
    const devServers = new Set<ViteDevServer>();
    let callbacks: DevErrorCallback[] = [];

    function handleConnection(ws: WebSocket, req: IncomingMessage) {
      if (callbacks?.length) {
        const id = getClientId(req);
        const now = Date.now();
        const nextCallbacks: DevErrorCallback[] = [];
        for (const entry of callbacks) {
          if (entry.id === id) {
            entry.callback(ws);
          } else if (entry.expires > now) {
            nextCallbacks.push(entry);
          }
        }
        callbacks = nextCallbacks;
      }
    }

    globalThis.__marko_run_dev__ = devGlobal = {
      devServers,
      addDevServer(devServer) {
        const originalClose = devServer.close;
        devServer.close = () => {
          devServers.delete(devServer);
          return originalClose.call(devServer);
        };
        devServers.add(devServer);

        devServer.ws.on("connection", handleConnection);
      },
      deleteDevServer(devServer) {
        devServers.delete(devServer);
        devServer.ws.off("connection", handleConnection);
      },
      clear() {
        callbacks = [];
        for (const devServer of devServers) {
          devServer.ws.off("connection", handleConnection);
          devServer.close();
        }
      },
      onClient(res, callback) {
        const expires = Date.now() + 1000;
        const id = Math.floor(Math.random() * expires).toString(36);
        callbacks.push({
          id,
          expires,
          callback,
        });

        res.setHeader(
          "set-cookie",
          `${ClientIdCookieName}=${id}; Path=/; Max-Age=100; HttpOnly`,
        );
      },
    };
  }

  return devGlobal;
}

export function createErrorMiddleware(
  devServer: ViteDevServer,
): Connect.ErrorHandleFunction {
  return function errorMiddleware(
    error: Rolldown.RolldownError,
    _req,
    res,
    _next,
  ) {
    if (!error.id) {
      devServer.config.logger.error(
        buildErrorMessage(error, [
          `\x1b[31;1mRequest failed with error: ${error.message}\x1b[0m`,
        ]),
      );
    }

    const preparedError = prepareError(error);

    res.statusCode = 500;
    res.end(`
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Error</title>
    <script type="module">
      const error = ${stripHtml(JSON.stringify(preparedError))}
      try {
        const { ErrorOverlay } = await import(${JSON.stringify(path.posix.join(devServer.config.base, "/@vite/client"))})
        document.body.appendChild(new ErrorOverlay(error))
      } catch {
        const p = document.createElement('p')
        p.textContent = 'Error overlay failed to load'
        document.body.appendChild(p);
      }
    </script>
  </head>
  <body>
    <h1>Internal Server Error</h1>
    <h2>${stripHtml(preparedError.message)}</h2>
    <pre>${stripHtml(preparedError.stack)}</pre>
  </body>
</html>
    `);
  };
}

function stripHtml(string: string) {
  return string.replace(/</g, "\\u003c");
}

const ClientIdCookieName = "marko-run-client-id";

function getClientId(req: IncomingMessage) {
  if (req.headers.cookie) {
    const cookie = req.headers.cookie
      .split(/;\s+/)
      .find((c) => c.startsWith(ClientIdCookieName));
    if (cookie) {
      return cookie.slice(ClientIdCookieName.length + 1);
    }
  }
}
