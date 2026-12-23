import assert from "assert";
import type { ConfigEnv, UserConfig } from "vite";

import markoRun from "../plugin";
import type { Adapter } from "../types";

type DevSourcemap = NonNullable<UserConfig["dev"]>["sourcemap"];

describe("dev css sourcemaps", () => {
  it("enables dev.sourcemap.css by default", async () => {
    const config = await runConfigHook();
    assert.deepEqual(config.dev?.sourcemap, { css: true });
  });

  for (const sourcemap of [false, { css: false }]) {
    it(`should keep a dev.sourcemap of ${JSON.stringify(sourcemap)} from the project`, async () => {
      const config = await runConfigHook({ dev: { sourcemap } });

      assert.equal(config.css?.devSourcemap, undefined);
      assert.equal(config.dev?.sourcemap, undefined);
    });
  }

  it("should add css to a dev.sourcemap object from the adapter", async () => {
    const config = await runConfigHook({}, adapterWith({ js: false }));

    assert.deepEqual(config.dev?.sourcemap, { js: false, css: true });
  });

  it("should keep a boolean dev.sourcemap from the adapter", async () => {
    const config = await runConfigHook({}, adapterWith(false));

    assert.equal(config.dev?.sourcemap, false);
  });
});

function adapterWith(sourcemap: DevSourcemap): Adapter {
  return {
    name: "test-adapter",
    viteConfig: () => ({ dev: { sourcemap } }),
  };
}

async function runConfigHook(
  userConfig: UserConfig = {},
  adapter: Adapter | null = null,
) {
  const plugin = markoRun({ adapter }).find(
    ({ name }) => name === "marko-run-vite:pre",
  )!;
  const config = plugin.config as (
    config: UserConfig,
    env: ConfigEnv,
  ) => Promise<UserConfig>;
  return config(
    { root: process.cwd(), logLevel: "silent", ...userConfig },
    { command: "serve", mode: "development" },
  );
}
