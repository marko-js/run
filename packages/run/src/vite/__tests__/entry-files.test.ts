import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import { createBuilder, type InlineConfig, type ViteDevServer } from "vite";

import { createDevServer } from "../../adapter/dev-server";
import markoRun from "../plugin";

describe("generated entry files", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(import.meta.dirname, "entries-"));
    write("server.js", 'export { fetch } from "@marko/run/router";');
    write("src/routes/+layout.marko", "<main><${input.renderBody}/></main>");
    write(
      "src/routes/+page.marko",
      "<h1>Page</h1>\nstyle { h1 { color: red } }",
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a dev server rendering while the app builds to the same output", async () => {
    let server: ViteDevServer | undefined;
    const http = createServer((req, res) => server!.middlewares(req, res));
    try {
      server = await createDevServer(appConfig());
      await new Promise<void>((resolve) =>
        http.listen(0, "127.0.0.1", resolve),
      );
      const { port } = http.address() as AddressInfo;
      const render = async () =>
        (await fetch(`http://127.0.0.1:${port}/`)).text();
      assert.match(await render(), /<main>.*<h1>Page/s);

      await (await createBuilder(buildConfig("dist"))).buildApp();
      write(
        "src/routes/+layout.marko",
        "<main>Edited<${input.renderBody}/></main>",
      );
      const deadline = Date.now() + 10_000;
      let html: string;
      do html = await render();
      while (!html.includes("Edited") && Date.now() < deadline);
      assert.match(html, /<main>Edited.*<h1>Page/s);
    } finally {
      http.close();
      await server?.close();
    }
  });

  it("keeps the entries a dev server leaves behind out of git", async () => {
    const server = await createDevServer(appConfig());
    try {
      const { pluginContainer } = server.environments.ssr;
      const router = await pluginContainer.resolveId("@marko/run/router");
      await pluginContainer.load(router!.id);
    } finally {
      await server.close();
    }
    const entries = path.join(root, ".marko-run/entries");
    assert.equal(fs.readdirSync(entries).length, 1);
    assert.equal(
      execFileSync("git", ["status", "--porcelain", "-uall", entries], {
        encoding: "utf8",
      }),
      "",
    );
  });

  it("renders a page restored after the dev server restarted", async () => {
    let server: ViteDevServer | undefined;
    const http = createServer((req, res) => server!.middlewares(req, res));
    try {
      server = await createDevServer(appConfig());
      await new Promise<void>((resolve) =>
        http.listen(0, "127.0.0.1", resolve),
      );
      const { port } = http.address() as AddressInfo;
      const waitFor = async (expected: RegExp) => {
        const deadline = Date.now() + 10_000;
        let response: string;
        do {
          const res = await fetch(`http://127.0.0.1:${port}/`);
          response = `${res.status} ${await res.text()}`;
        } while (!expected.test(response) && Date.now() < deadline);
        assert.match(response, expected);
      };
      await waitFor(/<main>.*<h1>Page/s);
      await server.restart();
      await waitFor(/<main>.*<h1>Page/s);

      fs.rmSync(path.join(root, "src/routes/+page.marko"));
      await waitFor(/^404/);
      write("src/routes/+page.marko", "<h1>Restored</h1>");
      await waitFor(/<main>.*<h1>Restored/s);
    } finally {
      http.close();
      await server?.close();
    }
  });

  it("serves a layout that was deleted and restored", async () => {
    const layout = "src/routes/+layout.marko";
    const server = await createDevServer(appConfig());
    const http = createServer(server.middlewares);
    try {
      await new Promise<void>((resolve) =>
        http.listen(0, "127.0.0.1", resolve),
      );
      const { port } = http.address() as AddressInfo;
      const waitFor = async (expected: RegExp) => {
        const signal = AbortSignal.timeout(10_000);
        let html: string;
        do {
          const res = await fetch(`http://127.0.0.1:${port}/`, { signal });
          html = await res.text();
        } while (!expected.test(html));
      };
      await waitFor(/<main>.*<h1>Page/s);
      fs.rmSync(path.join(root, layout));
      await waitFor(/^(?!.*<main>).*<h1>Page/s);
      write(layout, "<main>Restored<${input.renderBody}/></main>");
      await waitFor(/<main>Restored.*<h1>Page/s);
    } finally {
      http.closeAllConnections();
      http.close();
      await server.close();
    }
  });

  it("loads a layout that imports the router before the routes are generated", async () => {
    write(
      "src/routes/+layout.marko",
      'import { match } from "@marko/run/router";\n<main title=typeof match><${input.renderBody}/></main>',
    );
    const server = await createDevServer(appConfig());
    try {
      const layout = path.join(root, "src/routes/+layout.marko");
      assert(await server.environments.ssr.transformRequest(layout));
    } finally {
      await server.close();
    }
  });

  it("loads the whole router while another file has the routes generated", async () => {
    // Enough folders that finding the routes takes a while.
    for (let i = 0; i < 200; i++) {
      fs.mkdirSync(path.join(root, `src/routes/folder-${i}`));
    }
    const server = await createDevServer(appConfig());
    try {
      const { pluginContainer } = server.environments.ssr;
      const router = await pluginContainer.resolveId("@marko/run/router");
      const other = server.environments.client.pluginContainer.load(router!.id);
      await setImmediate();
      const loaded = await pluginContainer.load(router!.id);
      assert.match(JSON.stringify(loaded), /__marko_run__ = /);
      await other;
    } finally {
      await server.close();
    }
  });

  it("keeps builds of one app to different outputs apart", async () => {
    const second = await createBuilder(buildConfig("second"));
    const first = await createBuilder({
      ...buildConfig("first"),
      builder: {
        async buildApp(builder) {
          await builder.build(builder.environments.ssr);
          await second.buildApp();
          await builder.build(builder.environments.client);
        },
      },
    });
    await first.buildApp();

    for (const output of ["first", "second"]) {
      const assets = fs.readdirSync(path.join(root, output, "public/assets"));
      assert.ok(
        assets.some((file) => file.endsWith(".css")),
        `${output} has the page's styles`,
      );
    }
    assert.ok(!fs.existsSync(path.join(root, ".marko-run/entries")));
  });

  it("removes the entries of a build that fails", async () => {
    for (const failing of ["ssr", "client"]) {
      const { plugins, ...config } = buildConfig("dist");
      const builder = await createBuilder({
        ...config,
        plugins: [
          plugins,
          {
            name: "fail",
            renderChunk() {
              if (this.environment.name === failing) throw new Error(failing);
            },
          },
        ],
      });
      await assert.rejects(builder.buildApp(), new RegExp(failing));
      assert.ok(!fs.existsSync(path.join(root, ".marko-run/entries")), failing);
    }
  });

  function appConfig(): InlineConfig {
    return {
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [markoRun({ adapter: null })],
    };
  }

  function buildConfig(output: string): InlineConfig {
    return {
      ...appConfig(),
      environments: {
        ssr: { build: { ssr: "server.js", outDir: output } },
        client: { build: { outDir: `${output}/public` } },
      },
    };
  }

  function write(file: string, content: string) {
    const filePath = path.join(root, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
});
