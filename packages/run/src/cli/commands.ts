#!/usr/bin/env node

import fs from "fs";
import path from "path";
import { createBuilder, type InlineConfig, resolveConfig } from "vite";

import { resolveAdapter } from "../adapter";
import {
  default as plugin,
  defaultConfigPlugin,
  defaultPort,
  isPluginIncluded,
} from "../vite/plugin";
import type { StartDevOptions, StartPreviewOptions } from "../vite/types";
import { setExternalAdapterOptions } from "../vite/utils/config";
import {
  closeOnExit,
  getAvailablePort,
  type SpawnedServer,
} from "../vite/utils/server";

export const defaultConfigFileBases = ["vite.config"];
export const defaultConfigFileExts = [".js", ".cjs", ".mjs", ".ts", ".mts"];

/** The folders a build wrote to. */
interface Built {
  dir: string;
  clientDir: string;
}

export async function preview(
  { dir, clientDir }: Built,
  entry: string | undefined,
  distEntry: string | undefined,
  cwd: string,
  configFile: string,
  port?: number,
  envFile?: string,
  args: string[] = [],
): Promise<SpawnedServer> {
  const resolvedConfig = await resolveConfig(
    {
      root: cwd,
      configFile,
      logLevel: "silent",
      plugins: [defaultConfigPlugin],
    },
    "serve",
  );

  const [availablePort, adapter] = await Promise.all([
    getAvailablePort(
      port ??
        resolvedConfig.preview.port ??
        resolvedConfig.server.port ??
        defaultPort,
    ),
    resolveAdapter(resolvedConfig),
  ]);

  if (!adapter) {
    throw new Error("No adapter specified for 'serve' command");
  } else if (!adapter.startPreview) {
    throw new Error(`Adapter ${adapter.name} does not support 'serve' command`);
  }

  if (!entry) {
    entry = await adapter.getEntryFile?.();
  }

  const entryFile = distEntry
    ? path.join(dir, distEntry)
    : findFileWithExt(dir, "index", [".mjs", ".js"]);
  if (envFile) {
    envFile = path.resolve(cwd, envFile);
  }

  const options: StartPreviewOptions = {
    cwd,
    dir,
    clientDir,
    args,
    port: availablePort,
    envFile,
    entry,
  };

  return closeOnExit(
    await adapter.startPreview({
      entry: entryFile,
      options,
    }),
  );
}

export async function dev(
  entry: string | undefined,
  cwd: string,
  configFile: string,
  port?: number,
  envFile?: string,
  args: string[] = [],
): Promise<SpawnedServer> {
  const root = cwd;
  const resolvedConfig = await resolveConfig(
    {
      root,
      configFile,
      logLevel: "silent",
      plugins: [defaultConfigPlugin],
    },
    "serve",
  );

  if (envFile) {
    envFile = path.resolve(cwd, envFile);
  }

  const [availablePort, adapter] = await Promise.all([
    getAvailablePort(
      port ??
        resolvedConfig.server.port ??
        resolvedConfig.preview.port ??
        defaultPort,
    ),
    resolveAdapter(resolvedConfig),
  ]);

  if (!adapter) {
    throw new Error(
      "No adapter specified for 'dev' command without custom target", // Would the user know what a target is if presented with this error?
    );
  } else if (!adapter.startDev) {
    throw new Error(`Adapter '${adapter.name}' does not support 'dev' command`);
  }

  if (!entry) {
    entry = await adapter.getEntryFile?.();
  }

  let plugins =
    adapter.plugins && (await adapter.plugins({ root, command: "dev", entry }));
  if (!isPluginIncluded(resolvedConfig)) {
    plugins = (plugins || []).concat(plugin());
  }

  const config: InlineConfig = {
    root: cwd,
    configFile,
    plugins,
  };

  const options: StartDevOptions = {
    cwd,
    args,
    port: availablePort,
    envFile,
  };

  return closeOnExit(await adapter.startDev({ entry, config, options }));
}

export async function build(
  entry: string | undefined,
  cwd: string,
  configFile: string,
  outDir?: string,
  envFile?: string,
): Promise<Built> {
  const root = cwd;
  const resolvedConfig = await resolveConfig(
    {
      root,
      configFile,
      logLevel: "silent",
      build: { outDir },
      plugins: [defaultConfigPlugin],
    },
    "build",
    "production",
    "production",
  );
  const adapter = await resolveAdapter(resolvedConfig);

  if (!adapter) {
    throw new Error("No adapter specified for build command without entry"); // How should we suggest the user sets an entry for this error and others like it?
  }

  if (!entry) {
    entry = await adapter.getEntryFile?.();

    if (!entry) {
      throw new Error(
        `Adapter '${adapter.name}' does not support building without an entry`,
      );
    }
  }

  if (envFile) {
    envFile = path.resolve(cwd, envFile);
  }

  let plugins =
    adapter.plugins &&
    (await adapter.plugins({ root, command: "build", entry }));
  if (!isPluginIncluded(resolvedConfig)) {
    plugins = (plugins || []).concat(plugin());
  }

  const buildConfig = setExternalAdapterOptions<InlineConfig>(
    {
      root,
      configFile,
      plugins,
      build: { outDir },
      builder: { sharedConfigBuild: true },
      environments: {
        ssr: {
          build: {
            ssr: entry,
            target: "esnext",
            // Node loads the entry as ESM even in zero-config projects.
            rolldownOptions: { output: { entryFileNames: "index.mjs" } },
          },
        },
      },
    },
    {
      root,
      isBuild: true,
      envFile,
    },
  );

  const builder = await createBuilder(buildConfig);
  await builder.buildApp();
  const { ssr, client } = builder.environments;
  return {
    dir: path.resolve(ssr.config.root, ssr.config.build.outDir),
    clientDir: path.resolve(client.config.root, client.config.build.outDir),
  };
}

export async function getViteConfig(
  dir: string,
  configFile?: string,
  bases: string[] = defaultConfigFileBases,
  fallback: string = path.join(import.meta.dirname, "default.config.mjs"),
): Promise<string> {
  if (configFile) {
    const configFilePath = path.join(dir, configFile);
    if (!fs.existsSync(configFilePath)) {
      throw new Error(`No config file found at '${configFilePath}'`);
    }
    return configFile;
  }

  for (const base of bases) {
    configFile = findFileWithExt(dir, base);
    if (configFile) {
      return configFile;
    }
  }

  return fallback;
}

function findFileWithExt(
  dir: string,
  base: string,
  extensions: string[] = defaultConfigFileExts,
): string | undefined {
  for (const ext of extensions) {
    const filePath = path.join(dir, base + ext);
    if (fs.existsSync(filePath)) {
      return filePath;
    }
  }
  return undefined;
}
