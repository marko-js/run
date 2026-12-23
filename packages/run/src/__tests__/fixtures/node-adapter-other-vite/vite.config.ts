import marko from "@marko/run/vite";
import adapter from "@marko/run-adapter-node";
import { createRunnableDevEnvironment, defineConfig } from "vite";

export default defineConfig({
  plugins: [marko({ adapter: adapter() })],
  environments: {
    ssr: {
      dev: {
        createEnvironment(name, config) {
          const environment = createRunnableDevEnvironment(name, config);
          // The adapter only sees the middleware server. Give it what another
          // copy of Vite creates: the same methods, but from a different class.
          if (config.server.middlewareMode) {
            const runnable = Object.getPrototypeOf(environment);
            Object.setPrototypeOf(
              environment,
              Object.create(
                Object.getPrototypeOf(runnable),
                Object.getOwnPropertyDescriptors(runnable),
              ),
            );
          }
          return environment;
        },
      },
    },
  },
  server: {
    hmr: false,
  },
});
