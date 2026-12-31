import { getDevGlobal, resolveAdapter, runDevEntry } from "@marko/run/adapter";
import plugin, { defaultConfigPlugin, getAvailablePort } from "@marko/run/vite";
import path from "path";
import {
  createServer,
  isRunnableDevEnvironment,
  normalizePath,
  resolveConfig,
} from "vite";

let loader;

process
  .on("message", (message) => {
    switch (message.type) {
      case "start":
        return start(message.entry, message.config);
      case "shutdown":
        return shutdown();
    }
  })
  .send("ready");

async function start(entry, config) {
  if (config.plugins?.length) {
    const resolvedConfig = await resolveConfig(
      {
        root: config.root,
        configFile: config.configFile,
        logLevel: "silent",
        plugins: [defaultConfigPlugin],
      },
      "serve",
    );
    const adapter = await resolveAdapter(resolvedConfig);
    const plugins =
      (adapter.plugins &&
        (await adapter.plugins({
          root: config.root,
          command: "dev",
          entry,
        }))) ||
      [];

    if (config.plugins.some((plugin) => plugin.name === "marko-run-vite:pre")) {
      plugins.push(...plugin());
    }

    config.plugins = plugins;
  }

  // The worker owns config restarts. Keep its middleware serving requests
  // on the current runner until the replacement worker is listening.
  globalThis.__marko_run_vite_config__ = {
    ...config,
    plugins: [
      ...(config.plugins || []),
      {
        name: "marko-run:worker-middleware",
        configureServer(server) {
          server.watcher.unwatch(server.config.configFileDependencies);
        },
      },
    ],
  };

  loader = await createServer({
    ...config,
    plugins: [
      ...(config.plugins || []),
      restartOnEntryChange(path.resolve(config.root, entry)),
    ],
    // Entry edits start a fresh worker. Running the entry twice binds its port twice.
    server: { ...config.server, hmr: false },
    ssr: { external: ["@marko/run/router"] },
  });

  const port = await getAvailablePort();
  await loader.listen(port);

  const { ssr } = loader.environments;
  if (!isRunnableDevEnvironment(ssr)) {
    throw new Error("The Node dev worker needs a runnable SSR environment.");
  }
  runDevEntry(ssr, entry).catch((err) => {
    console.error(err);

    const devGlobal = getDevGlobal();
    for (const devServer of devGlobal.devServers) {
      const { message, stack = "" } = err;
      devServer.environments.client.hot.send({
        type: "error",
        err: { message, stack },
      });
    }
  });
}

function shutdown() {
  const devGlobal = getDevGlobal();
  for (const devServer of devGlobal.devServers) {
    devServer.environments.client.hot.send({ type: "full-reload" });
  }
  // Disconnected once the last request is answered, which can still load modules.
  process.once("disconnect", () => {
    devGlobal.clear();
    loader?.close();
  });
}

/**
 * Asks for a fresh worker when the entry, a module it imports, or the Vite
 * config changes. A plugin so the watcher survives Vite's own server restarts.
 */
function restartOnEntryChange(entryFile) {
  const entryId = normalizePath(entryFile);
  let request;
  return {
    name: "marko-run:dev-entry-restart",
    configureServer(server) {
      server.watcher.on("change", (changedFile) => {
        const file = normalizePath(changedFile);
        if (
          isConfigFile(server.config, file) ||
          importsFile(server.environments.ssr, entryId, file)
        ) {
          // One request for files saved together. Later edits ask again, since
          // this worker keeps serving when its replacement fails to start.
          clearTimeout(request);
          request = setTimeout(() => {
            if (process.connected) process.send("restart");
          }, 50);
        }
      });
    },
  };
}

function isConfigFile(config, file) {
  return (
    file === config.configFile || config.configFileDependencies.includes(file)
  );
}

function importsFile({ moduleGraph, runner }, entryId, file) {
  const queue = [...(moduleGraph.getModulesByFile(file) || [])];
  const seen = new Set(queue);
  for (const mod of queue) {
    if (mod.file === entryId) {
      return true;
    }
    for (const importer of mod.importers) {
      // The graph also has what the entry could import but never has.
      if (
        !seen.has(importer) &&
        runner.evaluatedModules.getModuleById(importer.id)
      ) {
        seen.add(importer);
        queue.push(importer);
      }
    }
  }
  return false;
}
