import baseAdapter, {
  type Adapter,
  closeSpawnedProcess,
} from "@marko/run/adapter";
import { execSync, spawn } from "child_process";
import path from "path";

import { createDevPlatform, isFallthrough } from "./dev-platform";

export type {
  NetlifyEdgePlatformInfo,
  NetlifyFunctionsPlatformInfo,
} from "./types";

const defaultEdgeEntry = path.join(import.meta.dirname, "default-edge-entry");
const defaultFunctionsEntry = path.join(
  import.meta.dirname,
  "default-functions-entry",
);

export interface Options {
  edge?: boolean;
}

export default function netlifyAdapter(options: Options = {}): Adapter {
  const { startDev } = baseAdapter({
    createPlatform: createDevPlatform,
    getEntryHandler,
  });
  const defaultEntry = options.edge ? defaultEdgeEntry : defaultFunctionsEntry;
  let isBuild = false;
  return {
    name: "netlify-adapter",

    configure(config) {
      isBuild = config.isBuild;
    },

    viteConfig() {
      if (isBuild) {
        return {
          ssr: {
            target: options.edge ? "webworker" : "node",
            resolve: {
              conditions: options.edge
                ? [
                    "worker",
                    "node",
                    "import",
                    "require",
                    "production",
                    "default",
                  ]
                : undefined,
            },
            noExternal: true,
          },
        };
      }
    },

    getEntryFile() {
      return defaultEntry;
    },

    startDev,

    buildEnd({ config, builtEntries }) {
      const publicDir = path.resolve(config.root, config.build.outDir);
      if (
        builtEntries.some((entry) => entry.startsWith(publicDir + path.sep))
      ) {
        throw new Error(
          `Netlify would publish your server code, because "${config.build.outDir}" holds both builds. Build the client to its own folder with \`environments.client.build.outDir\`.`,
        );
      }
    },

    async startPreview({ options: previewOptions }) {
      assertNetlifyCLI();

      const { port = 3000, cwd } = previewOptions;

      const args = [
        "dev",
        "--dir",
        // Run 0.11 doesn't pass `clientDir`.
        previewOptions.clientDir || path.join(previewOptions.dir, "public"),
        "--port",
        port.toString(),
        "--cwd",
        cwd,
      ];

      if (!options.edge) {
        args.push("--functions", previewOptions.dir);
      }

      args.push(...parseNetlifyArgs(previewOptions.args));

      // Join the command and args into a single string rather than passing an
      // args array alongside `shell: true`, which Node deprecates (DEP0190).
      const quoted = args.map((arg) => `"${arg}"`);
      const proc = spawn(["netlify", ...quoted].join(" "), {
        cwd,
        env: options.edge
          ? { ...process.env, DENO_TLS_CA_STORE: "mozilla,system" }
          : process.env,
        shell: true,
        detached: process.platform !== "win32",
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
      if (options.edge) {
        writer(
          `import type { NetlifyEdgePlatformInfo } from '@marko/run-adapter-netlify';`,
        );
        return "NetlifyEdgePlatformInfo";
      }
      writer(
        `import type { NetlifyFunctionsPlatformInfo } from '@marko/run-adapter-netlify';`,
      );
      return "NetlifyFunctionsPlatformInfo";
    },
  };
}
/** Serves dev requests through a function entry the way Netlify calls it: with the request and its `Context`. */
function getEntryHandler({ default: entry }: Record<string, any>) {
  if (typeof entry !== "function") {
    throw new Error(
      "A Netlify function entry's default export must be a `(request, context)` function.",
    );
  }
  return async (request: Request, context: unknown) => {
    const response = await entry(request, context);
    return isFallthrough(response) ? undefined : response;
  };
}

const devFlags = new RegExp(
  [
    "context=.+",
    "country=.+",
    "edge-inspect-brk(=.+)?",
    "edge-inspect(=.+)?",
    "functions=.+",
    "functions-port=.+",
    "geo=.+",
    "live",
    "offline",
    "session-id(=.+)?",
    "target-port=.+",
    "debug",
    "http-proxy(=.+)?",
    "http-proxy-certificate-filename(=.+)?",
  ]
    .map((flag) => {
      return `--${flag}`;
    })
    .join("|"),
);

function parseNetlifyArgs(args: string[]) {
  return args.filter((arg) => devFlags.test(arg));
}

function assertNetlifyCLI() {
  try {
    execSync("netlify --version");
  } catch (error) {
    console.warn(
      `Netlify CLI not found. Please install it globally with \`npm install -g netlify-cli\``,
    );
    process.exit(1);
  }
}
