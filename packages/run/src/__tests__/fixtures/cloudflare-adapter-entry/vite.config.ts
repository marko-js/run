import marko from "@marko/run/vite";
import adapter from "@marko/run-adapter-cloudflare";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [marko({ adapter: adapter() })],
  environments: {
    ssr: {
      build: { outDir: "dist/custom-worker" },
      // Found during the first request otherwise, which reloads the Worker.
      optimizeDeps: {
        include: [
          "@marko/run > @remix-run/form-data-parser",
          "marko/src/runtime/helpers/load-tag.js",
        ],
      },
    },
  },
  server: {
    hmr: false,
  },
});
