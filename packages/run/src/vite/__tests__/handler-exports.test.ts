import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createServer, isRunnableDevEnvironment } from "vite";

import markoRun from "../plugin";

describe("handler exports in dev", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(import.meta.dirname, "handler-"));
    fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("counts an overloaded function once", async () => {
    const respond = await serve(`
      export function GET(x: unknown): Response;
      export function GET(x: unknown) { return new Response("ok"); }
    `);
    assert.equal(await (await respond("GET")).text(), "ok");
  });

  it("ignores exported types", async () => {
    const respond = await serve(`
      export { GET };
      type GET = string;
      export type PUT = string;
      export interface PATCH {}
      export const POST = () => new Response("posted");
    `);
    assert.equal(await (await respond("POST")).text(), "posted");
    for (const method of ["GET", "PUT", "PATCH"]) {
      assert.equal((await respond(method)).status, 404, method);
    }
  });

  it("finds destructured, renamed and re-exported verbs", async () => {
    fs.writeFileSync(
      path.join(root, "src/other.ts"),
      'export const PATCH = () => new Response("PATCH");',
    );
    const respond = await serve(`
      const handler = (name: string) => () => new Response(name);
      export const { GET, POST } = { GET: handler("GET"), POST: handler("POST") };
      const put = handler("PUT");
      export { put as PUT };
      export { PATCH } from "../other";
    `);
    for (const method of ["GET", "POST", "PUT", "PATCH"]) {
      assert.equal(await (await respond(method)).text(), method);
    }
  });

  async function serve(handler: string) {
    fs.writeFileSync(path.join(root, "src/routes/+handler.ts"), handler);
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [markoRun({ adapter: null })],
      server: { middlewareMode: true, ws: false, watch: null },
    });
    try {
      const { ssr } = server.environments;
      assert.ok(isRunnableDevEnvironment(ssr));
      const router = await ssr.runner.import("@marko/run/router");
      return async (method: string): Promise<Response> =>
        router.fetch(new Request("http://localhost/", { method }), {});
    } finally {
      await server.close();
    }
  }
});
