import "@marko/run/router";

import type { IncomingMessage } from "http";
import type { Connect, RunnableDevEnvironment, ViteDevServer } from "vite";

import type { NodeMiddleware } from "./middleware";

declare global {
  var __marko_run_middleware__:
    | (<T extends any[]>(
        factory: (...args: T) => NodeMiddleware,
      ) => (...args: T) => NodeMiddleware)
    | undefined;
}

// Apps can run `marko-run dev`, which sets the Vite config, with a `NODE_ENV` of
// their own. Builds define `NODE_ENV`, which drops all but the first branch.
export default (globalThis.__marko_run_middleware__ ??=
  process.env.NODE_ENV === "production" ||
  (process.env.NODE_ENV &&
    process.env.NODE_ENV !== "development" &&
    !globalThis.__marko_run_vite_config__)
    ? (factory) => factory
    : (() => {
        let devServer: ViteDevServer;
        let loadRouter: () => Promise<unknown>;
        let errorMiddleware: Connect.ErrorHandleFunction | undefined;
        let devMiddleware: NodeMiddleware = async (req, res, next) => {
          await initPromise;
          devMiddleware(req, res, next);
        };

        const seenReqs = new WeakSet<IncomingMessage>();
        const initPromise = (async () => {
          const adapter = await import("@marko/run/adapter");
          devServer = await adapter.createViteDevServer(
            globalThis.__marko_run_vite_config__,
          );

          loadRouter = () => {
            // An app can install its own Vite, whose classes aren't these.
            const { runner } = devServer.environments
              .ssr as RunnableDevEnvironment;
            if (!runner) {
              throw new Error(
                "The Node adapter needs a runnable SSR environment.",
              );
            }
            return runner.import("@marko/run/router");
          };
          await loadRouter();

          errorMiddleware = adapter.createErrorMiddleware(devServer);
          devMiddleware = (req, res, next) => {
            if (seenReqs.has(req)) {
              return next?.();
            }
            seenReqs.add(req);
            devServer.middlewares(req, res, next);
          };
        })();

        return (factory) =>
          (...args) => {
            const middleware = factory(...args);

            return (req, res, next) => {
              const handleError = (err: Error | undefined) => {
                if (err) {
                  errorMiddleware!(err, req, res, next!);
                  return;
                }
                next?.();
              };

              devMiddleware(req, res, async (err) => {
                if (err) {
                  handleError(err);
                  return;
                }

                try {
                  await loadRouter();
                } catch (err) {
                  handleError(err as Error);
                  return;
                }

                middleware(req, res, handleError);
              });
            };
          };
      })());
