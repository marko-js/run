import type { Plugin } from "vite";

export function requireNativeMagicString(
  wrap?: <T extends object>(context: T) => T,
): Plugin {
  let transformed = false;
  return {
    name: "test:native-magic-string",
    apply: "build",
    configResolved(config) {
      const plugin = config.plugins.find(
        (p) => p.name === "marko-run-vite:post",
      );
      if (!plugin) return;
      const hook = plugin.transform;
      if (!hook || typeof hook === "function")
        throw new Error("Missing Run transform");
      const { handler } = hook;
      hook.handler = async function (code, id, meta) {
        const result = await handler.call(
          wrap ? wrap(this) : this,
          code,
          id,
          meta,
        );
        if (result && typeof result === "object" && result.code) {
          if (result.code !== meta.magicString) {
            throw new Error(`Expected the build's magic string for ${id}`);
          }
          transformed = true;
        }
        return result;
      };
    },
    generateBundle() {
      if (this.environment.name === "client" && !transformed) {
        throw new Error("Expected a Run.href replacement");
      }
    },
  };
}
