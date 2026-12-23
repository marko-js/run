import { build } from "esbuild";
import fs from "fs";

// Bundles the adapter in the current folder: what it exports, and each `*-entry`.
await build({
  entryPoints: fs
    .readdirSync("src")
    .filter((file) => /^(index|middleware|runtime|.+-entry)\.[jt]s$/.test(file))
    .map((file) => `src/${file}`),
  outdir: "dist",
  format: "esm",
  platform: "node",
  target: "node22.15",
  bundle: true,
  packages: "external",
});
