import assert from "node:assert/strict";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import netlify from "@marko/run-adapter-netlify";
import staticAdapter from "@marko/run-adapter-static";
import vercel from "@marko/run-adapter-vercel";
import { createBuilder } from "vite";

import * as cli from "../../cli/commands";
import type { Adapter } from "../index";
import markoRun from "../plugin";
import { waitForServer } from "../utils/server";

describe("adapter output", () => {
  let root: string;

  beforeEach(() => {
    // Previews pass these paths through a shell.
    root = fs.mkdtempSync(path.join(import.meta.dirname, "adapter (output) "));
    write("src/routes/+page.marko", "<h1>Page</h1>");
    write("public/robots.txt", "");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const adapter of [netlify(), staticAdapter(), vercel()]) {
    it(`never publishes server code with the ${adapter.name}`, async () => {
      for (const entryName of ["index.mjs", "assets/index.mjs"]) {
        await assert.rejects(
          buildApp(adapter, { client: "dist", entryName }),
          /would publish your server code, because "dist" holds both builds/,
        );
      }
      assert.ok(!fs.existsSync(path.join(root, ".vercel")));
    });
  }

  it("keeps server code out of the assets folder", async () => {
    await buildApp(netlify(), {});
    assert.deepEqual(
      fs.readdirSync(path.join(root, "dist")).filter((it) => !/\.js$/.test(it)),
      ["public"],
    );
  });

  for (const entryName of ["server/index.mjs", "assets/index.mjs"]) {
    it(`deploys every server chunk to Vercel when the entry is ${entryName}`, async () => {
      write("src/message.js", 'export default "Lazy";');
      write(
        "src/routes/lazy/+handler.js",
        `export const GET = async () =>
          new Response((await import("../../message.js")).default);`,
      );
      await buildApp(vercel(), { entryName });
      const funcDir = path.join(root, ".vercel/output/functions/index.func");
      assert.ok(!fs.existsSync(path.join(funcDir, "public")));
      const { handler } = JSON.parse(
        fs.readFileSync(path.join(funcDir, ".vc-config.json"), "utf8"),
      );
      const entry = pathToFileURL(path.join(funcDir, handler)).href;
      const { default: serve } = await import(entry);
      const response = await serve.fetch(new Request("http://localhost/lazy"));
      assert.equal(await response.text(), "Lazy");
    });
  }

  for (const client of ["web", "dist/client"]) {
    it(`publishes the client folder ${client} with the vercel-adapter`, async () => {
      await buildApp(vercel(), { client, entryName: "index.mjs" });
      const output = path.join(root, ".vercel/output");
      assert.ok(fs.existsSync(path.join(output, "static/robots.txt")));
      const files = fs.readdirSync(path.join(output, "functions/index.func"));
      assert.ok(files.includes("index.mjs"));
      assert.ok(!files.includes("client") && !files.includes("src"));
    });
  }

  it("prerenders into the client folder and previews it", async () => {
    const requests = ["/", "/robots.txt"];
    assert.deepEqual(await previewStatuses("static", requests), [200, 200]);
    assert.ok(fs.existsSync(path.join(root, "web/index.html")));
  });

  for (const [name, config] of Object.entries({
    "only the server folder is set": `
      plugins: [marko({ adapter: adapter() })],
      environments: { ssr: { build: { outDir: "backend" } } },`,
    "a plugin sets the client folder": `
      plugins: [marko({ adapter: adapter() }), {
        name: "client-folder",
        config: () => ({ environments: { client: { build: { outDir: "web" } } } }),
      }],`,
    "a plugin sets it only for builds": `
      plugins: [marko({ adapter: adapter() }), {
        name: "client-folder",
        apply: "build",
        config: () => ({ environments: { client: { build: { outDir: "web" } } } }),
      }],`,
  })) {
    it(`previews the folder it built when ${name}`, async () => {
      const configFile = writeConfig("static", config);
      const requests = ["/", "/robots.txt"];
      assert.deepEqual(
        await previewStatuses("static", requests, configFile),
        [200, 200],
      );
    });
  }

  it("previews the folder it built when the CLI adds the plugin", async () => {
    write(
      "package.json",
      '{ "dependencies": { "@marko/run-adapter-static": "*" } }',
    );
    const configFile = write(
      "vite.config.mjs",
      `export default {
        logLevel: "silent",
        environments: { client: { build: { outDir: "web" } } },
      };`,
    );
    const requests = ["/", "/robots.txt"];
    assert.deepEqual(
      await previewStatuses("static", requests, configFile),
      [200, 200],
    );
  });

  it("prerenders a custom entry into the client folder", async () => {
    write(
      "server.mjs",
      `import { createMiddleware } from "@marko/run/adapter/middleware";
      import { fetch } from "@marko/run/router";
      import { createServer } from "node:http";
      createServer(createMiddleware(fetch)).listen(process.env.PORT);`,
    );
    await cli.build("server.mjs", root, writeConfig("static"));
    assert.ok(fs.existsSync(path.join(root, "web/index.html")));
  });

  it("previews the client folder with the netlify-adapter", async () => {
    // The real CLI downloads a runtime and opens a browser.
    const cliFile = write(
      "bin/netlify.mjs",
      `import fs from "node:fs";
      import { createServer } from "node:http";
      const option = (name) => process.argv[process.argv.indexOf(name) + 1];
      if (process.argv[2] === "dev") {
        createServer((req, res) => {
          res.statusCode = fs.existsSync(option("--dir") + req.url) ? 200 : 404;
          res.end();
        }).listen(option("--port"));
      }`,
    );
    write("bin/netlify.cmd", `@node "${cliFile}" %*`);
    const bin = write("bin/netlify", `#!/bin/sh\nexec node "${cliFile}" "$@"`);
    fs.chmodSync(bin, 0o755);

    const { PATH } = process.env;
    process.env.PATH = path.dirname(bin) + path.delimiter + PATH;
    try {
      const requests = ["/robots.txt", "/missing.txt"];
      assert.deepEqual(await previewStatuses("netlify", requests), [200, 404]);
    } finally {
      process.env.PATH = PATH;
    }
  });

  for (const [name, adapter] of Object.entries({
    "Netlify functions": netlify(),
    "Netlify edge functions": netlify({ edge: true }),
    Vercel: vercel(),
  })) {
    it(`bundles dependencies for ${name} when the server only has an input`, async () => {
      await buildApp(adapter, { entryName: "index.mjs", input: true });
      const code = fs.readFileSync(path.join(root, "dist/index.mjs"), "utf8");
      const packages = [...code.matchAll(/^import .*["']([^."'].*)["'];$/gm)]
        .map(([, id]) => id)
        .filter((id) => !isBuiltin(id));
      assert.deepEqual(packages, []);
    });
  }

  async function previewStatuses(
    adapter: string,
    requests: string[],
    configFile = writeConfig(adapter),
  ) {
    const built = await cli.build(undefined, root, configFile);
    const server = await cli.preview(
      built,
      undefined,
      undefined,
      root,
      configFile,
    );
    try {
      await waitForServer(server.port);
      const origin = `http://localhost:${server.port}`;
      const statuses: number[] = [];
      for (const url of requests) {
        const response = await fetch(origin + url, { redirect: "manual" });
        statuses.push(response.status);
      }
      return statuses;
    } finally {
      await server.close();
    }
  }

  function writeConfig(
    adapter: string,
    config = `
      plugins: [marko({ adapter: adapter() })],
      environments: { client: { build: { outDir: "web" } } },`,
  ) {
    return write(
      "vite.config.mjs",
      `import marko from "@marko/run/vite";
      import adapter from "@marko/run-adapter-${adapter}";
      export default {
        logLevel: "silent",${config}
      };`,
    );
  }

  async function buildApp(
    adapter: Adapter,
    options: { client?: string; entryName?: string; input?: boolean },
  ) {
    const entry = await adapter.getEntryFile!();
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [markoRun({ adapter })],
      builder: { sharedConfigBuild: true },
      environments: {
        ssr: {
          build: {
            ssr: options.input ? undefined : entry,
            rolldownOptions: {
              input: options.input ? entry : undefined,
              output: options.entryName
                ? { entryFileNames: options.entryName }
                : undefined,
            },
          },
        },
        client: { build: { outDir: options.client } },
      },
    });
    await builder.buildApp();
  }

  function write(file: string, content: string) {
    const filePath = path.join(root, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return filePath;
  }
});
