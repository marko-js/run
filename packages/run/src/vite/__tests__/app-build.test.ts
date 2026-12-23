import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  build,
  createBuilder,
  createLogger,
  resolveConfig,
  type UserConfig,
} from "vite";

import defaultAdapter from "../../adapter";
import * as cli from "../../cli/commands";
import markoRun from "../plugin";
import type { Route } from "../types";

describe("Vite app builds", () => {
  it("builds a Storybook preview without a server", async () => {
    const previous = process.env.STORYBOOK;
    try {
      process.env.STORYBOOK = "true";
      await build({
        root: path.join(
          import.meta.dirname,
          "../../__tests__/fixtures/adapter-is-entry",
        ),
        configFile: false,
        logLevel: "silent",
        plugins: [markoRun()],
        build: {
          write: false,
          rolldownOptions: { input: "src/components/counter.marko" },
        },
      });
    } finally {
      if (previous === undefined) delete process.env.STORYBOOK;
      else process.env.STORYBOOK = previous;
    }
  });

  it("scans routes relative to the configured root", async () => {
    const root = path.join(import.meta.dirname, "app");
    const config = await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [markoRun({ adapter: null })],
      },
      "serve",
    );
    assert.equal(
      config.environments.client.optimizeDeps.entries?.[0],
      "src/routes/**/*+{page,layout}.marko",
    );
  });

  it("preserves an explicit dependency scan", async () => {
    const config = await resolveConfig(
      {
        configFile: false,
        logLevel: "silent",
        plugins: [markoRun({ adapter: null })],
        optimizeDeps: { entries: ["custom.marko"] },
      },
      "serve",
    );
    assert.deepEqual(config.environments.client.optimizeDeps.entries, [
      "custom.marko",
    ]);
  });

  it("defaults to a public subdirectory unless the client output is explicit", async () => {
    async function clientDir(app: UserConfig, adapter: UserConfig = {}) {
      const config = await resolveConfig(
        {
          configFile: false,
          logLevel: "silent",
          plugins: [
            markoRun({
              adapter: { name: "test", viteConfig: () => adapter },
            }),
          ],
          ...app,
        },
        "build",
      );
      return config.environments.client.build.outDir;
    }

    const build = { outDir: "dist" };
    const shared = { environments: { client: { build } } };
    assert.equal(await clientDir({}), path.join("dist", "public"));
    assert.equal(
      await clientDir({ build: { outDir: "output" } }),
      path.join("output", "public"),
    );
    assert.equal(await clientDir({}, { build }), "dist");
    assert.equal(await clientDir({}, shared), "dist");
    assert.equal(await clientDir(shared), "dist");
  });

  it("refuses to build the server inside the public client folder", async () => {
    const resolve = (server: string, client?: string) =>
      resolveConfig(
        {
          configFile: false,
          logLevel: "silent",
          plugins: [markoRun({ adapter: null })],
          environments: {
            ssr: { build: { outDir: server } },
            client: { build: { outDir: client } },
          },
        },
        "build",
      );
    const inside = /"dist\/\S*server" is inside .*"dist"/;
    await assert.rejects(resolve("dist/server", "dist"), inside);
    await assert.rejects(resolve("dist/assets/server", "./dist/"), inside);
    await resolve("dist", "dist");
    await resolve("dist-other", "dist");
    await resolve("dist/server", "dist/client");
    await resolve("dist", "dist/public");
    await resolve("dist");
  });

  it("checks the folder that --output selects", async () => {
    const root = fs.mkdtempSync(path.join(import.meta.dirname, "output-"));
    const configFile = path.join(root, "vite.config.mjs");
    try {
      fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/routes/+page.marko"),
        "<h1>Page</h1>",
      );
      fs.writeFileSync(
        configFile,
        `import marko from "@marko/run/vite";
        export default {
          logLevel: "silent",
          plugins: [marko()],
          build: { outDir: "dist/server" },
          environments: { client: { build: { outDir: "dist" } } },
        };`,
      );
      const run = (outDir?: string) =>
        cli.build(undefined, root, configFile, outDir);
      await assert.rejects(run(), /is inside/);
      assert.ok(!fs.existsSync(path.join(root, "dist")));
      await run("server");
      assert.ok(fs.existsSync(path.join(root, "server/index.mjs")));
      await assert.rejects(run("dist/other"), /"dist\/other" is inside/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cleans only the configured outputs and rebuilds generated entries", async () => {
    const dir = fs.mkdtempSync(path.join(import.meta.dirname, "outputs-"));
    const root = path.join(dir, "app");
    const server = path.join(dir, "server");
    const client = path.join(root, "web");
    const dist = path.join(root, "dist");
    const pages: string[][] = [];
    try {
      for (const output of [dist, server, client]) {
        fs.mkdirSync(output, { recursive: true });
        fs.writeFileSync(path.join(output, "previous"), "");
      }
      const routes = path.join(root, "src/routes");
      fs.mkdirSync(routes, { recursive: true });
      fs.writeFileSync(path.join(routes, "+page.marko"), "<h1>Page</h1>");
      fs.writeFileSync(
        path.join(root, "server.js"),
        'export { fetch } from "@marko/run/router";',
      );
      const worker = path.join(root, "worker.js");
      fs.writeFileSync(worker, 'console.log("first");');
      const rolldownOptions = { external: ["fsevents"] };
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          markoRun({
            adapter: null,
            emitRoutes(routes) {
              pages.push(routes.map((route) => route.path.id));
            },
          }),
        ],
        build: { rolldownOptions },
        environments: {
          ssr: {
            build: { ssr: "server.js", outDir: server, emptyOutDir: true },
          },
          client: { build: { outDir: "web", emptyOutDir: false } },
          worker: {
            consumer: "client",
            build: {
              outDir: "worker",
              rolldownOptions: {
                input: worker,
                output: { entryFileNames: "worker.js" },
              },
            },
          },
        },
      });
      assert.equal(builder.config.build.outDir, "dist");
      assert.ok(!("output" in rolldownOptions));
      const output =
        builder.environments.ssr.config.build.rolldownOptions.output;
      assert.ok(output && !Array.isArray(output));
      assert.equal(output.chunkFileNames, "_[hash].js");
      await builder.buildApp();
      assert.ok(fs.existsSync(path.join(dist, "previous")));
      assert.ok(fs.existsSync(path.join(client, "previous")));
      assert.ok(!fs.existsSync(path.join(server, "previous")));
      fs.writeFileSync(worker, 'console.log("second");');
      fs.mkdirSync(path.join(routes, "new"));
      fs.writeFileSync(path.join(routes, "new/+page.marko"), "<h1>New</h1>");
      await builder.buildApp();
      assert.match(
        fs.readFileSync(path.join(root, "worker/worker.js"), "utf8"),
        /second/,
      );
      assert.deepEqual(pages, [["/"], ["/", "/new"]]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds the server first when the client supplies its own input", async () => {
    const root = fs.mkdtempSync(path.join(import.meta.dirname, "standalone-"));
    try {
      fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
      fs.writeFileSync(path.join(root, "src/routes/+page.marko"), "<div/>");
      fs.writeFileSync(
        path.join(root, "server.js"),
        'export { fetch } from "@marko/run/router";',
      );
      fs.writeFileSync(path.join(root, "client.js"), 'console.log("client");');
      const builds: string[] = [];
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          markoRun({ adapter: null }),
          {
            name: "order",
            buildStart() {
              builds.push(this.environment.name);
            },
          },
        ],
        environments: {
          client: { input: "client.js" },
          ssr: { build: { ssr: "server.js" } },
        },
      });
      await builder.buildApp();
      assert.deepEqual(builds, ["ssr", "client"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps each app's routes and entries together across interleaved builds", async () => {
    const dir = fs.mkdtempSync(path.join(import.meta.dirname, "build-"));
    const completed: string[] = [];

    async function app(
      name: string,
      outDir: string,
      between?: () => Promise<void>,
    ) {
      const root = path.join(dir, name);
      fs.mkdirSync(path.join(root, "src/routes", name), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/routes", name, "+page.marko"),
        "<h1>Page</h1>",
      );
      fs.writeFileSync(
        path.join(root, "server.js"),
        'export { fetch } from "@marko/run/router";',
      );
      return createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          markoRun({
            adapter: {
              name: "test",
              buildEnd({ routes, builtEntries, sourceEntries, config }) {
                assert.deepEqual(
                  routes.list.map((route) => route.path.id),
                  ["/" + name],
                );
                assert.deepEqual(sourceEntries, ["server.js"]);
                assert.equal(builtEntries.length, 1);
                assert.ok(builtEntries[0].startsWith(root + path.sep));
                assert.match(
                  fs.readFileSync(builtEntries[0], "utf8"),
                  /\bfetch\b/,
                );
                assert.equal(config.build.outDir, outDir);
                completed.push(name);
              },
            },
          }),
        ],
        builder: {
          async buildApp(builder) {
            await builder.build(builder.environments.ssr);
            await between?.();
            await builder.build(builder.environments.client);
          },
        },
        environments: {
          ssr: { input: "server.js" },
          client: { build: { outDir } },
        },
      });
    }

    try {
      const second = await app("second", "dist/client");
      const first = await app("first", "dist", () => second.buildApp());
      await first.buildApp();
      assert.deepEqual(completed, ["second", "first"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not run the adapter after a failed client build", async () => {
    const root = fs.mkdtempSync(path.join(import.meta.dirname, "failed-"));
    const adapterRuns: string[] = [];
    async function buildApp(failingHook?: "transform" | "renderChunk") {
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          markoRun({
            adapter: {
              name: "test-adapter",
              buildEnd: () => void adapterRuns.push(`${failingHook}`),
            },
          }),
          failingHook && {
            name: "fail",
            applyToEnvironment: ({ name }) => name === "client",
            [failingHook]() {
              throw new Error(`Failed in ${failingHook}`);
            },
          },
        ],
        environments: { ssr: { build: { ssr: "server.js" } } },
      });
      await builder.buildApp();
    }

    try {
      fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/routes/+page.marko"),
        "<h1>Page</h1>",
      );
      fs.writeFileSync(
        path.join(root, "server.js"),
        'export { fetch } from "@marko/run/router";',
      );
      await assert.rejects(buildApp("transform"), /Failed in transform/);
      await assert.rejects(buildApp("renderChunk"), /Failed in renderChunk/);
      await buildApp();
      assert.deepEqual(adapterRuns, ["undefined"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports routes for a server that never imports the router", async () => {
    const root = fs.mkdtempSync(path.join(import.meta.dirname, "no-router-"));
    const reported: Record<string, unknown> = {};
    const report = (hook: string, routes: Route[]) => {
      reported[hook] = routes.map((route) => route.handler?.verbs);
    };
    try {
      fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/routes/+handler.js"),
        'export const GET = () => new Response("ok");',
      );
      fs.writeFileSync(path.join(root, "server.js"), "export default 42;");
      fs.writeFileSync(path.join(root, "client.js"), "");
      fs.writeFileSync(path.join(root, "tsconfig.json"), "{}");
      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          markoRun({
            emitRoutes: (routes) => report("emitRoutes", routes),
            adapter: {
              name: "test",
              buildEnd: ({ routes }) => report("buildEnd", routes.list),
            },
          }),
        ],
        environments: {
          ssr: { build: { ssr: "server.js" } },
          client: { input: "client.js" },
        },
      });
      await builder.buildApp();
      assert.deepEqual(reported, {
        emitRoutes: [["get"]],
        buildEnd: [["get"]],
      });
      assert.ok(fs.existsSync(path.join(root, ".marko-run/routes.d.ts")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("warns when the default server cannot serve public files", async () => {
    const root = fs.mkdtempSync(path.join(import.meta.dirname, "public-"));
    const adapter = defaultAdapter();
    const defaultEntry = await adapter.getEntryFile!();
    async function warnings(entry: string, outDir?: string) {
      const messages: string[] = [];
      const logger = createLogger("silent");
      logger.warn = (message) => messages.push(message);
      const builder = await createBuilder({
        root,
        configFile: false,
        customLogger: logger,
        plugins: [markoRun({ adapter })],
        builder: { sharedConfigBuild: true },
        environments: {
          ssr: { build: { ssr: entry } },
          client: { build: { outDir } },
        },
      });
      await builder.buildApp();
      return messages.filter((message) => message.includes("public files"));
    }

    try {
      fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "src/routes/+page.marko"),
        "<h1>Page</h1>",
      );
      fs.writeFileSync(
        path.join(root, "server.js"),
        'export { fetch } from "@marko/run/router";',
      );
      assert.equal((await warnings(defaultEntry!, "dist")).length, 0);

      fs.mkdirSync(path.join(root, "public"));
      fs.writeFileSync(path.join(root, "public/robots.txt"), "");
      assert.equal((await warnings(defaultEntry!, "dist")).length, 1);
      assert.equal((await warnings(defaultEntry!, "dist/web")).length, 0);
      assert.equal((await warnings(defaultEntry!)).length, 0);
      assert.equal((await warnings("server.js", "dist")).length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
