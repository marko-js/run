import { build, type BuildOptions } from "esbuild";
import { cp } from "fs/promises";

const opts: BuildOptions = {
  outdir: "dist",
  outbase: "src",
  format: "esm",
  platform: "node",
  target: "node22.15",
  bundle: true,
  packages: "external",
};

await Promise.all([
  build({
    ...opts,
    entryPoints: [
      "src/vite/index.ts",
      "src/runtime/index.ts",
      "src/runtime/router.ts",
      "src/runtime/client.ts",
      "src/runtime/patch.ts",
      "src/runtime/url-builder.ts",
      "src/runtime/internal.ts",
      "src/adapter/index.ts",
      "src/adapter/middleware.ts",
    ],
  }),
  build({
    ...opts,
    entryPoints: ["src/cli/index.ts"],
    outExtension: { ".js": ".mjs" },
  }),
  ...[
    "cli/default.config.mjs",
    "adapter/default-entry.mjs",
    "adapter/load-dev-worker.mjs",
  ].map((file) => cp(`src/${file}`, `dist/${file}`)),
]);
