import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { createDevServer } from "../../adapter/dev-server";
import markoRun from "../plugin";

describe("repairing a route in dev", () => {
  const files = {
    "src/routes/+handler.js": 'export const GET = () => new Response("Home");',
    "src/routes/+middleware.js": "export default (_, next) => next();",
  };

  for (const file of Object.keys(files) as (keyof typeof files)[]) {
    it(`serves again after a syntax error in ${path.basename(file)}`, async () => {
      const root = fs.mkdtempSync(path.join(import.meta.dirname, "repair-"));
      const write = (file: string, content: string) =>
        fs.writeFileSync(path.join(root, file), content);
      fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
      for (const [name, content] of Object.entries(files)) write(name, content);

      const devServer = await createDevServer({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [markoRun({ adapter: null })],
      });
      const http = createServer(devServer.middlewares);
      try {
        await once(http.listen(0, "127.0.0.1"), "listening");
        const { port } = http.address() as AddressInfo;
        // The watcher drops a change soon after another, so save until it lands.
        const saveUntil = async (content: string, expected: number) => {
          const deadline = Date.now() + 8_000;
          let status: number;
          do {
            write(file, content);
            ({ status } = await fetch(`http://127.0.0.1:${port}/`));
          } while (status !== expected && Date.now() < deadline);
          assert.equal(status, expected);
        };

        await saveUntil(files[file], 200);
        await saveUntil("export default {", 500);
        await saveUntil(files[file], 200);
      } finally {
        http.close();
        await devServer.close();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
