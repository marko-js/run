import { defineConfig } from "vite";

import { requireNativeMagicString } from "../../native-magic-string";

export default defineConfig({
  plugins: [requireNativeMagicString(foreignContext)],
  server: {
    hmr: false,
  },
});

function foreignContext<T extends object>(context: T): T {
  const environment = new Proxy(
    (context as { environment: object }).environment,
    {
      get: (target, key) => Reflect.get(target, key, target),
      getPrototypeOf: () => Object.prototype,
    },
  );
  return new Proxy(context, {
    get(target, key) {
      if (key === "environment") {
        return environment;
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
