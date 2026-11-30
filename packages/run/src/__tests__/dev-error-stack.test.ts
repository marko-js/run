import assert from "assert";
import cluster, { type Worker } from "cluster";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { format } from "util";
import { createLogger, type ViteDevServer } from "vite";

import { closeServer, createDevServer } from "../adapter";
import { killWorker, spawnServerWorker } from "../vite/utils/server";

const loadDevWorker = path.join(__dirname, "../adapter/load-dev-worker.mjs");

describe("dev error stack", () => {
  const { sourceMapsEnabled } = process;
  const { NODE_ENV } = process.env;
  let root: string;
  let devServer: ViteDevServer | undefined;
  let server: http.Server | undefined;
  let logged: string[];

  beforeEach(() => {
    process.env.NODE_ENV = "development";
    // The suite runs under tsx, which turns on Node's source maps; `marko-run dev`
    // starts without them.
    process.setSourceMapsEnabled(false);
    logged = [];
    // The real path keeps Windows 8.3 short names (RUNNER~1 on CI) out of
    // the watched root, where they abort node in libuv's fs-event assert.
    root = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "dev-error-"),
    );
  });

  afterEach(async () => {
    process.env.NODE_ENV = NODE_ENV;
    process.setSourceMapsEnabled(sourceMapsEnabled);
    await Promise.all([devServer?.close(), server && closeServer(server)]);
    devServer = server = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const [kind, thrown] of [
    ["an error", `new Error("failed request")`],
    ["a frozen error", `Object.freeze(new Error("failed request"))`],
    [
      "an error that inherits its stack",
      `Object.create(new Error("failed request"))`,
    ],
  ]) {
    it(`should locate ${kind} from a request`, async () => {
      const url = await serve(`export function fetch() {
  throw ${thrown};
}`);
      const body = await (await fetch(url)).text();

      assert.match(body, /<h2>failed request<\/h2>/);
      assert.deepEqual(linesIn(body, "router"), [8]);
      assert.deepEqual(linesIn(logged.join("\n"), "router"), [8]);
    });
  }

  it("should locate a module that fails to load", async () => {
    const url = await serve(`throw new Error("failed load");`);
    const body = await (await fetch(url)).text();

    assert.match(body, /<h2>failed load<\/h2>/);
    assert.deepEqual(linesIn(body, "router"), [7]);
    // Vite logs the failed load, then the dev server logs the failed request.
    assert.equal(logged.length, 2);
    for (const message of logged) {
      assert.deepEqual(linesIn(message, "router"), [7]);
    }
  });

  it("should locate an error the app logs itself", async () => {
    const url = await serve(`export function fetch() {
  try {
    throw new Error("logged");
  } catch (error) {
    console.error(error);
  }
  return new Response("handled");
}`);
    const { error } = console;
    console.error = (...args) => logged.push(format(...args));
    try {
      assert.equal(await (await fetch(url)).text(), "handled");
    } finally {
      console.error = error;
    }

    assert.match(logged.join("\n"), /Error: logged/);
    assert.deepEqual(linesIn(logged.join("\n"), "router"), [9]);
  });

  it("should locate a failure after the first flush in the overlay", async () => {
    const url = await serve(`let stream: ReadableStreamDefaultController;
export function fetch(request: Request) {
  if (request.url.endsWith("/fail")) {
    stream.error(new Error("failed stream"));
    return new Response();
  }
  return new Response(
    new ReadableStream({
      start(controller) {
        (stream = controller).enqueue(new TextEncoder().encode("flushed"));
      },
    }),
  );
}`);
    const res = await fetch(url, { headers: { accept: "text/html" } });
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const ws = new WebSocket(url.replace("http", "ws"), {
      protocols: "vite-hmr",
      headers: { cookie },
    } as unknown as string);
    const overlay = new Promise<string>((resolve, reject) => {
      ws.onerror = () => reject(new Error("Overlay connection failed"));
      ws.onmessage = ({ data }) => {
        const { type, err } = JSON.parse(data);
        if (type === "error") resolve(err.stack);
      };
    });
    try {
      await Promise.race([
        overlay,
        new Promise((resolve) => (ws.onopen = resolve)),
      ]);
      await fetch(`${url}/fail`);

      assert.deepEqual(linesIn(await overlay, "router"), [10]);
      assert.deepEqual(linesIn(await res.text(), "router"), [10]);
    } finally {
      ws.close();
    }
  });

  // Workers inherit this suite's tsx, which turns Node's source maps on.
  for (const nodeMaps of [true, false]) {
    it(`should locate a custom entry that fails to load with Node's source maps ${nodeMaps ? "on" : "off"}`, async () => {
      writeModule("entry.ts", `throw new Error("failed entry");`);
      const output = await loadEntry(
        "entry.ts",
        nodeMaps
          ? []
          : [
              "--import",
              "data:text/javascript,process.setSourceMapsEnabled(false)",
            ],
      );

      assert.deepEqual(linesIn(output, "entry"), [7]);
    });
  }

  /** Serves the code as the router, starting on line 7 of its file. */
  async function serve(code: string) {
    const router = writeModule("router.ts", code);
    server = http.createServer((req, res) => devServer!.middlewares(req, res));
    devServer = await createDevServer({
      root,
      configFile: false,
      customLogger: {
        ...createLogger("silent"),
        error: (message) => logged.push(message),
      },
      resolve: { alias: { "@marko/run/router": router } },
      // Shares this server's port, since other processes race for Vite's.
      server: { hmr: { server } },
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  /** Loads the entry in the dev worker and gets its output once it logs the failure. */
  async function loadEntry(entry: string, execArgv: string[]) {
    const { silent } = cluster.settings;
    let worker: Worker;
    try {
      cluster.settings.silent = true;
      worker = await spawnServerWorker(loadDevWorker, execArgv);
    } finally {
      cluster.settings.silent = silent;
    }

    try {
      return await new Promise<string>((resolve, reject) => {
        let output = "";
        const timeout = setTimeout(
          () => reject(new Error(`Entry failure not logged:\n${output}`)),
          10000,
        );
        for (const stream of [worker.process.stdout, worker.process.stderr]) {
          stream!.setEncoding("utf8").on("data", (chunk: string) => {
            output += chunk;
            if (/^Error: .+\n\s+at .+entry\.ts:\d+/m.test(output)) {
              clearTimeout(timeout);
              resolve(output);
            }
          });
        }
        worker.send({
          type: "start",
          entry,
          config: { root, configFile: false },
        });
      });
    } finally {
      await killWorker(worker);
    }
  }

  /** Writes the code on line 7 of the file. */
  function writeModule(name: string, code: string) {
    const file = path.join(root, name);
    // Type-only lines are stripped, so a stack that is not mapped or is mapped
    // twice lands on another line.
    fs.writeFileSync(
      file,
      [
        ...Array.from({ length: 6 }, (_, i) => `type T${i} = string;`),
        code,
        ...Array.from({ length: 20 }, (_, i) => `const value${i} = ${i};`),
      ].join("\n"),
    );
    return file;
  }
});

/** The unique lines of `<name>.ts` that the text mentions. */
function linesIn(text: string, name: string) {
  return [
    ...new Set(
      Array.from(
        text.matchAll(new RegExp(`${name}\\.ts:(\\d+)`, "g")),
        (m) => +m[1],
      ),
    ),
  ];
}
