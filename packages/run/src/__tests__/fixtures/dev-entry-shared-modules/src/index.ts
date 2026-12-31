import { routerMiddleware } from "@marko/run-adapter-node/middleware";
import express from "express";

// Starts loading the routes, which must not run the state before it is set up.
const router = routerMiddleware();

await new Promise((resolve) => setTimeout(resolve, 500));
process.env.ENTRY_SETUP = "done";

const { default: instance } = await import("./state");

express()
  .use((req, _res, next) => {
    req.headers["x-entry-instance"] = instance;
    next();
  })
  .use(router)
  .listen(process.env.PORT);
