import { type Adapter, closeSpawnedProcess } from "@marko/run/adapter";
import { loadEnv } from "@marko/run/vite";
import { spawn } from "child_process";
import fs from "fs";
import { createRequire } from "module";
import path from "path";

export type { CloudflareEnv, CloudflarePlatformInfo } from "./types";

const defaultEntry = path.join(import.meta.dirname, "default-entry");

/** Used when the Wrangler config doesn't provide one. */
const COMPATIBILITY_DATE = "2024-11-01";

/**
 * The @marko/run adapter for Cloudflare Workers, wrapping
 * @cloudflare/vite-plugin. The plugin is pinned to Vite's `ssr` environment —
 * the one @marko/run builds its server into — so it makes that environment
 * workerd-shaped (resolve conditions, dev module runner, deploy output) while
 * marko-run keeps owning routing and the linked client/server build.
 */
export default function cloudflareAdapter(): Adapter {
  return {
    name: "cloudflare-adapter",

    async plugins({ root, entry }) {
      const { cloudflare } = await import("@cloudflare/vite-plugin");

      return cloudflare({
        viteEnvironment: { name: "ssr" },
        config(workerConfig) {
          const overrides: Record<string, unknown> = {
            main: resolveEntryFile(
              entry ? path.resolve(root, entry) : defaultEntry,
            ),
          };
          if (!workerConfig.compatibility_date) {
            overrides.compatibility_date = COMPATIBILITY_DATE;
          }
          if (!workerConfig.compatibility_flags?.length) {
            overrides.compatibility_flags = ["nodejs_compat"];
          }
          if (!workerConfig.assets?.binding) {
            overrides.assets = { binding: "ASSETS" };
          }
          return overrides;
        },
      });
    },

    getEntryFile() {
      return defaultEntry;
    },

    async startDev({ config, options }) {
      const { createServer } = await import("vite");
      const { port = 3000, envFile } = options;

      if (envFile) {
        await loadEnv(envFile);
      }

      // The Cloudflare plugin (from `plugins()`) takes over the `ssr`
      // environment's dev module runner, so this plain Vite dev server runs
      // the Worker — and marko-run's routes — inside workerd.
      // marko-run already picked a free port, so taking another would leave
      // it reporting the wrong one.
      const server = await createServer({
        ...config,
        server: { ...config.server, port, strictPort: true },
      });
      await server.listen();
      server.printUrls();

      return {
        port: server.config.server.port ?? port,
        close: () => server.close(),
      };
    },

    async startPreview({ options }) {
      const { port = 3000, cwd, dir, envFile } = options;
      if (envFile) {
        await loadEnv(envFile);
      }

      const direct = path.join(dir, "wrangler.json");
      const wranglerConfig = fs.existsSync(direct)
        ? direct
        : path.join(dir, "ssr", "wrangler.json");
      if (!fs.existsSync(wranglerConfig)) {
        throw new Error(
          `No Wrangler config found at '${wranglerConfig}' — run the build first.`,
        );
      }

      const wranglerArgs = parseWranglerArgs(options.args);
      const require = createRequire(import.meta.url);
      const pkg = require.resolve("wrangler/package.json");
      const args = [
        path.resolve(path.dirname(pkg), require(pkg).bin.wrangler),
        "dev",
        "--config",
        wranglerConfig,
        "--port",
        port.toString(),
        ...wranglerArgs,
        ...(await viteServerArgs(cwd, wranglerArgs)),
      ];
      // Share dev's local bindings rather than keep them beside the build.
      if (!hasFlag(wranglerArgs, "persist-to")) {
        args.push("--persist-to", path.join(cwd, ".wrangler", "state"));
      }

      const proc = spawn(process.execPath, args, {
        cwd,
        detached: process.platform !== "win32",
      });

      proc.on("error", (err) => {
        console.error("Failed to start wrangler preview server:", err);
      });

      if (process.env.NODE_ENV !== "test") {
        proc.stdout.pipe(process.stdout);
      }
      proc.stderr.pipe(process.stderr);

      return {
        port,
        close() {
          return closeSpawnedProcess(proc);
        },
      };
    },

    typeInfo(writer) {
      writer(
        `import type { CloudflarePlatformInfo } from '@marko/run-adapter-cloudflare';`,
      );
      return "CloudflarePlatformInfo";
    },
  };
}

/**
 * Resolve the extension the CLI leaves off the adapter's default entry, since
 * Wrangler requires `main` to be an existing file.
 */
function resolveEntryFile(entry: string): string {
  if (!path.extname(entry)) {
    for (const ext of [".ts", ".mjs", ".js"]) {
      if (fs.existsSync(entry + ext)) {
        return entry + ext;
      }
    }
  }
  return entry;
}

/**
 * Wrangler flags for the `host` and `https` of the project's Vite config
 * (`preview`, falling back to `server`), so one config covers dev and
 * preview: a host means listening there (`true`, every interface), and a
 * key and cert pair means serving over TLS. Flags passed to preview win.
 */
async function viteServerArgs(cwd: string, given: string[]) {
  const { resolveConfig } = await import("vite");
  const config = await resolveConfig(
    { root: cwd, logLevel: "silent" },
    "serve",
  );
  const args: string[] = [];
  const host = config.preview.host ?? config.server.host;
  if (host && !hasFlag(given, "ip")) {
    args.push("--ip", host === true ? "0.0.0.0" : host);
  }
  const https = config.preview.https ?? config.server.https;
  if (https?.key && https?.cert && !hasFlag(given, "local-protocol")) {
    // Wrangler takes the key and cert as files, so they go in Vite's cache,
    // out of the build output.
    const dir = path.join(config.cacheDir, "cloudflare-preview");
    fs.mkdirSync(dir, { recursive: true });
    const write = (name: string, value: unknown) => {
      const file = path.join(dir, name);
      fs.writeFileSync(
        file,
        Array.isArray(value) ? value.join("\n") : (value as string | Buffer),
      );
      return file;
    };
    args.push(
      "--local-protocol",
      "https",
      "--https-key-path",
      write("key.pem", https.key),
      "--https-cert-path",
      write("cert.pem", https.cert),
    );
  }
  return args;
}

/** The `wrangler dev` flags preview passes on that take a value. */
const valueFlags = new Set([
  "compatibility-date",
  "compatibility-flags",
  "env",
  "ip",
  "local-protocol",
  "https-key-path",
  "https-cert-path",
  "inspector-port",
  "persist-to",
]);

/** The `wrangler dev` flags preview passes on that take none. */
const switchFlags = new Set([
  "live-reload",
  "remote",
  "local",
  "show-interactive-dev-session",
]);

/**
 * The flags preview was given that `wrangler dev` takes, a value flag with
 * its value whether written `--flag=value` or `--flag value`. As in wrangler,
 * a flag after a value flag is the next flag, not its value.
 */
function parseWranglerArgs(args: string[]) {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const name = flagName(arg);
    if (switchFlags.has(name)) {
      kept.push(arg);
    } else if (valueFlags.has(name)) {
      if (arg.includes("=")) {
        kept.push(arg);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
        kept.push(arg, args[++i]);
      }
    }
  }
  return kept;
}

function hasFlag(args: string[], name: string) {
  return args.some((arg) => flagName(arg) === name);
}

function flagName(arg: string) {
  return arg.startsWith("--") ? arg.slice(2).split("=", 1)[0] : "";
}
