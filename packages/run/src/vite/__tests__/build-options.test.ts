import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createBuilder, type InlineConfig, mergeConfig } from "vite";

import defaultAdapter from "../../adapter";
import type { Adapter, Options } from "../index";
import markoRun from "../plugin";
import { getAvailablePort, spawnServer } from "../utils/server";

describe("build options", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(import.meta.dirname, "options-"));
    write("package.json", '{ "browserslist": "chrome 60" }');
    write("server.js", 'export { fetch } from "@marko/run/router";');
    write("public/robots.txt", "");
    write(
      "src/routes/+page.marko",
      [
        "class { onMount() { console.log(window.missing?.value) } }",
        "<h1>Page</h1>",
        "style { h1 { color: red } }",
      ].join("\n"),
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("never serves its own code from a folder shared with the client", async () => {
    const entry = await defaultAdapter().getEntryFile!();
    await buildApp(
      {},
      { environments: { client: { build: { outDir: "dist" } } } },
      entry,
    );
    const port = await getAvailablePort();
    const server = await spawnServer(
      `node ${path.join(root, "dist/index.mjs")}`,
      [],
      port,
    );
    try {
      const status = async (url: string) =>
        (await fetch(`http://localhost:${port}${url}`)).status;
      const [script] = files("dist/assets", ".js");
      assert.equal(await status("/"), 200);
      assert.equal(await status(`/assets/${script}`), 200);
      assert.equal(await status("/index.mjs"), 404);
    } finally {
      await server.close();
    }
  });

  it("refuses to write server chunks into the client's assets folder", async () => {
    const entry = await defaultAdapter().getEntryFile!();
    const build = (outDir: string, assetsDir?: string) =>
      buildApp(
        {},
        {
          environments: {
            client: { build: { outDir, assetsDir } },
            ssr: {
              build: {
                rolldownOptions: {
                  output: { chunkFileNames: "assets/[name]-[hash].js" },
                },
              },
            },
          },
        },
        entry,
      );
    write("src/message.js", 'export default "Lazy";');
    write(
      "src/routes/lazy/+handler.js",
      `export const GET = async () =>
        new Response((await import("../../message.js")).default);`,
    );
    for (const assetsDir of [undefined, ""]) {
      await assert.rejects(
        build("dist", assetsDir),
        /would publish your server code.*"assets\/message-/,
      );
    }
    assert.ok(!fs.existsSync(path.join(root, "dist/assets")));
    await build("dist/public");
  });

  it("keeps public files and source maps out of the server output", async () => {
    await buildApp();
    assert.deepEqual(fs.readdirSync(path.join(root, "dist")).sort(), [
      "index.mjs",
      "public",
    ]);
    assert.ok(fs.existsSync(path.join(root, "dist/public/robots.txt")));
    assert.ok(files("dist/public/assets", ".js.map").length);
  });

  it("applies `build.assetsDir`", async () => {
    await buildApp({}, { build: { assetsDir: "static" } });
    assert.ok(files("dist/public/static", ".js").length);
    assert.ok(files("dist/public/static", ".css").length);
    assert.ok(!fs.existsSync(path.join(root, "dist/public/assets")));
  });

  it("compiles browser code for the app's browserslist", async () => {
    await buildApp();
    const code = files("dist/public/assets", ".js").map((file) =>
      read(path.join("dist/public/assets", file)),
    );
    assert.match(code.join("\n"), /missing/);
    assert.doesNotMatch(code.join("\n"), /missing\?\./);
  });

  it("uses the adapter's options where the app sets none", async () => {
    const adapter = {
      name: "test-adapter",
      pluginOptions: () => ({ routesDir: "src/pages" }),
    };
    write("src/pages/+page.marko", "<h1>Adapter route</h1>");
    write("app/routes/+page.marko", "<h1>App route</h1>");
    const render = async (options: Options) => {
      fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
      await buildApp({ adapter, ...options });
      return read("dist/index.mjs");
    };
    assert.match(await render({}), /Adapter route/);
    assert.match(await render({ routesDir: "app/routes" }), /App route/);
  });

  it("emits routes to both the adapter and the app", async () => {
    const calls: string[] = [];
    const emitRoutes = () => void calls.push("app");
    const build = (pluginOptions: Adapter["pluginOptions"]) =>
      buildApp(
        { emitRoutes, adapter: { name: "test-adapter", pluginOptions } },
        // By default Vite resolves the config again for each environment.
        { builder: { sharedConfigBuild: false } },
      );
    await build((options) =>
      Object.assign(options, { emitRoutes: () => void calls.push("adapter") }),
    );
    assert.deepEqual(calls.splice(0), ["adapter", "app"]);
    // An adapter can return the options it was given.
    await build((options) => options);
    assert.deepEqual(calls, ["app"]);
  });

  it("passes `basePathVar` to `@marko/vite`", async () => {
    await buildApp({ basePathVar: "assetBase" });
    const globals = globalThis as { assetBase?: string };
    try {
      globals.assetBase = "https://cdn.example/assets/";
      const { fetch } = await import(
        pathToFileURL(path.join(root, "dist/index.mjs")).href
      );
      const response = await fetch(new Request("http://localhost/"), {});
      assert.match(
        await response.text(),
        /"https:\/\/cdn\.example\/assets\/index-/,
      );
    } finally {
      delete globals.assetBase;
    }
  });

  it("passes `translator` to `@marko/vite`", async () => {
    write("src/routes/+page.marko", "<h1>Page</h1>");
    await buildApp({ translator: "@marko/runtime-tags/translator" });
    assert.match(read("dist/index.mjs"), /["']@marko\/runtime-tags\//);
  });

  it("builds browser files for templates that `isEntry` selects", async () => {
    write("src/email.marko", "<p>Email</p>\nstyle { p { color: blue } }");
    // Run only selects templates that a route file imports itself.
    write("src/email.js", 'export { default } from "./email.marko";');
    write(
      "src/routes/email/+handler.js",
      `import email from "../../email.js";
      export const GET = () => new Response(email.stream({}));`,
    );
    await buildApp({ isEntry: (file) => file.endsWith("email.marko") });
    const styles = files("dist/public/assets", ".css").map((file) =>
      read(path.join("dist/public/assets", file)),
    );
    assert.match(styles.join("\n"), /blue|#00f/);
  });

  async function buildApp(
    options?: Options,
    config: InlineConfig = {},
    entry = "server.js",
  ) {
    const builder = await createBuilder(
      mergeConfig<InlineConfig, InlineConfig>(
        {
          root,
          configFile: false,
          logLevel: "silent",
          plugins: [markoRun({ adapter: null, ...options })],
          builder: { sharedConfigBuild: true },
          environments: {
            ssr: {
              build: {
                ssr: entry,
                rolldownOptions: { output: { entryFileNames: "index.mjs" } },
              },
            },
          },
        },
        config,
      ),
    );
    await builder.buildApp();
  }

  function files(dir: string, ext: string) {
    return fs
      .readdirSync(path.join(root, dir))
      .filter((file) => file.endsWith(ext));
  }

  function read(file: string) {
    return fs.readFileSync(path.join(root, file), "utf8");
  }

  function write(file: string, content: string) {
    const filePath = path.join(root, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
});
