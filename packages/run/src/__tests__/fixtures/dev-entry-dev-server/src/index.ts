import { createDevServer } from "@marko/run/adapter";
import { createServer } from "http";

import { instance } from "./state";

const devServer = await createDevServer();

createServer((req, res) => {
  req.headers["x-entry-instance"] = instance;
  devServer.middlewares(req, res);
}).listen(process.env.PORT);
