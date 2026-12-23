import assert from "assert";
import fs from "fs";
import { createServer, type ServerResponse } from "http";
import os from "os";
import path from "path";
import type { ViteDevServer } from "vite";

import {
  createDevServer,
  createViteDevServer,
  getDevGlobal,
} from "../adapter/dev-server";

describe("dev server restart", () => {
  let root: string;
  let server: ViteDevServer | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "dev-restart-"),
    );
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reuses an entry until restart and maps entry errors to its source", async () => {
    const entry = path.join(root, "entry.ts");
    fs.writeFileSync(entry, 'export const value: string = "first";');
    let loads = 0;
    server = await createDevServer(
      {
        root,
        configFile: false,
        logLevel: "silent",
        server: { watch: null },
        plugins: [
          {
            name: "test-router",
            resolveId(id) {
              if (id === "@marko/run/router") return "\0router";
            },
            load(id) {
              if (id === "\0router") return "export {}";
            },
          },
        ],
      },
      {
        entry,
        getEntryHandler(module) {
          loads++;
          return async () => new Response(module.value);
        },
      },
    );
    const http = createServer((req, res) => server!.middlewares(req, res));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as { port: number };
    const request = () => fetch(`http://127.0.0.1:${port}/`);
    try {
      assert.equal(await (await request()).text(), "first");
      assert.equal(await (await request()).text(), "first");
      assert.equal(loads, 1);
      fs.writeFileSync(entry, 'export const value: string = "second";');
      await server.restart();
      assert.equal(await (await request()).text(), "second");
      assert.equal(loads, 2);
      fs.writeFileSync(
        entry,
        'type Value = string;\nthrow new Error("entry failed");',
      );
      await server.restart();
      const response = await request();
      assert.equal(response.status, 500);
      assert.match(await response.text(), /entry\.ts:2:/);
    } finally {
      http.close();
    }
  });

  // Vite restarts with a new server and websocket after a config edit.
  it("should keep the restarted server registered for client errors", async () => {
    server = await createViteDevServer({
      root,
      configFile: false,
      logLevel: "silent",
    });
    await server.restart();

    const devGlobal = getDevGlobal();
    assert.equal(devGlobal.devServers.size, 1);

    const port = (server.config.server.hmr as { port: number }).port;
    assert.equal(await reachesClientCallback(port), true);

    await server.close();
    server = undefined;
    assert.equal(devGlobal.devServers.size, 0);
  });
});

function reachesClientCallback(port: number) {
  return new Promise<boolean>((resolve) => {
    let cookie = "";
    const res = {
      setHeader(_name: string, value: string) {
        cookie = value.split(";")[0];
      },
    } as unknown as ServerResponse;
    const timeout = setTimeout(() => resolve(false), 2000);
    getDevGlobal().onClient(res, () => {
      clearTimeout(timeout);
      resolve(true);
    });

    const ws = new WebSocket(`ws://localhost:${port}`, {
      protocols: "vite-hmr",
      headers: { cookie },
    } as unknown as string);
    ws.onopen = () => ws.close();
    ws.onerror = () => {
      clearTimeout(timeout);
      resolve(false);
    };
  });
}
