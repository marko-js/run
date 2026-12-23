import { defineConfig } from "vite";

import { requireNativeMagicString } from "../../native-magic-string";

export default defineConfig({
  plugins: [requireNativeMagicString()],
  server: {
    hmr: false,
  },
});
